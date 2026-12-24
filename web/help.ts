// The help page is plain HTML. Only the theme switch needs a script.

import { setUpTheme } from './theme.ts';

setUpTheme(document.getElementById('theme') as HTMLSelectElement);
