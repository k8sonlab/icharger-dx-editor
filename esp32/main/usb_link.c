#include "usb_link.h"
#include <string.h>
#include "esp_intr_alloc.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "usb/usb_host.h"

#define SEND_TIMEOUT_MS 1000

static const char *TAG = "usb";
static usb_host_client_handle_t client;
static volatile uint8_t plugged; // the address of the last device that appeared, or 0
static volatile bool gone, closing, in_flight, out_flight;
static usb_device_handle_t device, gone_device;
static usb_transfer_t *in, *out;
static uint8_t interface, in_ep, out_ep;
static uint16_t in_size;
static QueueHandle_t reports;
static SemaphoreHandle_t sent;

static void on_client_event(const usb_host_client_event_msg_t *event, void *unused) {
  if (event->event == USB_HOST_CLIENT_EVENT_NEW_DEV) plugged = event->new_dev.address;
  else if (event->event == USB_HOST_CLIENT_EVENT_DEV_GONE) {
    gone_device = event->dev_gone.dev_hdl;
    gone = true;
    plugged = 0;
  }
}

static void library_task(void *unused) {
  for (;;) {
    uint32_t flags;
    usb_host_lib_handle_events(portMAX_DELAY, &flags);
  }
}

static void client_task(void *unused) {
  for (;;) usb_host_client_handle_events(client, portMAX_DELAY);
}

void usb_start(void) {
  reports = xQueueCreate(8, IC_REPORT_SIZE);
  sent = xSemaphoreCreateBinary();
  const usb_host_config_t host = { .intr_flags = ESP_INTR_FLAG_LEVEL1 };
  ESP_ERROR_CHECK(usb_host_install(&host));
  xTaskCreate(library_task, "usb_lib", 4096, NULL, 10, NULL);
  const usb_host_client_config_t config = { .max_num_event_msg = 8, .async = { .client_event_callback = on_client_event } };
  ESP_ERROR_CHECK(usb_host_client_register(&config, &client));
  xTaskCreate(client_task, "usb_client", 4096, NULL, 9, NULL);
}

static void on_in(usb_transfer_t *t) {
  if (t->status == USB_TRANSFER_STATUS_COMPLETED && t->actual_num_bytes > 0) {
    uint8_t report[IC_REPORT_SIZE] = { 0 };
    int n = t->actual_num_bytes < IC_REPORT_SIZE ? t->actual_num_bytes : IC_REPORT_SIZE;
    memcpy(report, t->data_buffer, (size_t)n);
    xQueueSend(reports, report, 0);
  }
  if (!closing && !gone) {
    if (t->status != USB_TRANSFER_STATUS_COMPLETED) { // the endpoint halted
      usb_host_endpoint_flush(t->device_handle, in_ep);
      usb_host_endpoint_clear(t->device_handle, in_ep);
    }
    if (usb_host_transfer_submit(t) == ESP_OK) return;
  }
  in_flight = false;
}

static void on_out(usb_transfer_t *t) {
  if (t->status != USB_TRANSFER_STATUS_COMPLETED) ESP_LOGW(TAG, "Sending failed (%d)", t->status);
  out_flight = false;
  xSemaphoreGive(sent);
}

static bool link_send(void *ctx, const uint8_t *report) {
  if (gone || out_flight) return false;
  out->device_handle = device;
  out->callback = on_out;
  xSemaphoreTake(sent, 0);
  esp_err_t err;
  out_flight = true;
  if (out_ep) {
    memcpy(out->data_buffer, report, IC_REPORT_SIZE);
    out->num_bytes = IC_REPORT_SIZE;
    out->bEndpointAddress = out_ep;
    err = usb_host_transfer_submit(out);
  } else { // no OUT endpoint: SET_REPORT over the control endpoint
    usb_setup_packet_t *setup = (usb_setup_packet_t *)out->data_buffer;
    *setup = (usb_setup_packet_t){ .bmRequestType = 0x21, .bRequest = 0x09, .wValue = 0x0200, .wIndex = interface, .wLength = IC_REPORT_SIZE };
    memcpy(out->data_buffer + USB_SETUP_PACKET_SIZE, report, IC_REPORT_SIZE);
    out->num_bytes = USB_SETUP_PACKET_SIZE + IC_REPORT_SIZE;
    out->bEndpointAddress = 0;
    err = usb_host_transfer_submit_control(client, out);
  }
  if (err != ESP_OK) {
    out_flight = false;
    return false;
  }
  return xSemaphoreTake(sent, pdMS_TO_TICKS(SEND_TIMEOUT_MS)) == pdTRUE && out->status == USB_TRANSFER_STATUS_COMPLETED;
}

static bool link_receive(void *ctx, uint8_t *report, int timeout_ms) {
  // In short waits, so that an unplugged charger is not waited for.
  for (int left = timeout_ms; left > 0 && !gone; left -= 100) {
    if (xQueueReceive(reports, report, pdMS_TO_TICKS(left < 100 ? left : 100)) == pdTRUE) return true;
  }
  return false;
}

static void link_drain(void *ctx) { xQueueReset(reports); }
static uint32_t link_now(void *ctx) { return (uint32_t)(esp_timer_get_time() / 1000); }
static void link_sleep(void *ctx, int ms) { vTaskDelay(pdMS_TO_TICKS(gone ? 10 : ms)); }

/** The HID interface and its interrupt endpoints. */
static bool find_endpoints(const usb_config_desc_t *config) {
  int offset = 0;
  const usb_standard_desc_t *d = (const usb_standard_desc_t *)config;
  bool hid = false;
  in_ep = out_ep = 0;
  while ((d = usb_parse_next_descriptor(d, config->wTotalLength, &offset))) {
    if (d->bDescriptorType == USB_B_DESCRIPTOR_TYPE_INTERFACE) {
      if (hid && in_ep) break;
      const usb_intf_desc_t *i = (const usb_intf_desc_t *)d;
      hid = i->bInterfaceClass == USB_CLASS_HID && i->bAlternateSetting == 0;
      if (hid) {
        interface = i->bInterfaceNumber;
        in_ep = out_ep = 0;
      }
    } else if (hid && d->bDescriptorType == USB_B_DESCRIPTOR_TYPE_ENDPOINT) {
      const usb_ep_desc_t *e = (const usb_ep_desc_t *)d;
      if ((e->bmAttributes & USB_BM_ATTRIBUTES_XFERTYPE_MASK) != USB_BM_ATTRIBUTES_XFER_INT) continue;
      if (e->bEndpointAddress & 0x80) {
        in_ep = e->bEndpointAddress;
        in_size = e->wMaxPacketSize;
      } else out_ep = e->bEndpointAddress;
    }
  }
  return in_ep != 0;
}

bool usb_link_open(chg_link_t *link) {
  uint8_t address = plugged;
  if (!address || usb_host_device_open(client, address, &device) != ESP_OK) return false;
  gone = closing = false;
  gone_device = NULL;
  const usb_device_desc_t *descriptor;
  const usb_config_desc_t *config;
  if (usb_host_get_device_descriptor(device, &descriptor) != ESP_OK
      || descriptor->idVendor != IC_USB_VENDOR || descriptor->idProduct != IC_USB_PRODUCT
      || usb_host_get_active_config_descriptor(device, &config) != ESP_OK || !find_endpoints(config)
      || in_size < IC_REPORT_SIZE || usb_host_interface_claim(client, device, interface, 0) != ESP_OK) {
    ESP_LOGW(TAG, "This device is not a charger that can be read");
    usb_host_device_close(client, device);
    device = NULL;
    plugged = 0;
    return false;
  }
  ESP_ERROR_CHECK(usb_host_transfer_alloc(in_size, 0, &in));
  ESP_ERROR_CHECK(usb_host_transfer_alloc(USB_SETUP_PACKET_SIZE + IC_REPORT_SIZE, 0, &out));
  xQueueReset(reports);
  in->device_handle = device;
  in->bEndpointAddress = in_ep;
  in->callback = on_in;
  in->num_bytes = in_size;
  out_flight = false;
  in_flight = true;
  if (usb_host_transfer_submit(in) != ESP_OK) in_flight = false;
  *link = (chg_link_t){ link_send, link_receive, link_drain, link_now, link_sleep, NULL };
  ESP_LOGI(TAG, "Charger opened");
  return true;
}

bool usb_link_gone(void) { return gone && (!gone_device || gone_device == device); }

void usb_link_close(void) {
  if (!device) return;
  closing = true;
  if (!gone) {
    const uint8_t endpoints[2] = { in_ep, out_ep };
    for (int i = 0; i < 2; i++) {
      if (!endpoints[i]) continue;
      usb_host_endpoint_halt(device, endpoints[i]);
      usb_host_endpoint_flush(device, endpoints[i]);
    }
  }
  for (int i = 0; i < 200 && (in_flight || out_flight); i++) vTaskDelay(pdMS_TO_TICKS(10));
  if (!gone) {
    if (in_ep) usb_host_endpoint_clear(device, in_ep);
    if (out_ep) usb_host_endpoint_clear(device, out_ep);
  }
  usb_host_interface_release(client, device, interface);
  if (!in_flight) usb_host_transfer_free(in);
  if (!out_flight) usb_host_transfer_free(out);
  usb_host_device_close(client, device);
  device = NULL;
}
