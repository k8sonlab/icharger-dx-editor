// The help page is plain HTML. Only the theme switch and the visit count need a script.

import { setUpTheme } from './theme.ts';
import { countView } from './count.ts';

setUpTheme(document.getElementById('theme') as HTMLSelectElement);
countView('/help');
