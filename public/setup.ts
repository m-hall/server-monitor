// The app opens this page as /setup#t=<one-time token>&u=<suggested username>. The token lives in the URL
// fragment, which the browser never sends to any server or logs; it goes back only inside the form POST.
const params = new URLSearchParams(location.hash.slice(1));
// Every element looked up here is in setup.html.
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const form = $('setup-form');
const error = $('error');

const MESSAGES: Record<string, string> = {
  username: 'Enter a username (up to 100 characters, no line breaks).',
  short: 'The password must be at least 12 characters.',
  long: 'The password is too long (1024 characters at most).',
  mismatch: "The passwords don't match.",
  token: 'That setup link has expired. Choose “Create Login…” from the Server Monitor menu bar icon to get a new one.',
  locked: 'Too many attempts. Wait a moment and try again.',
};

const token = params.get('t');
if (token) {
  $<HTMLInputElement>('token').value = token;
  const username = $<HTMLInputElement>('username');
  const suggested = params.get('u');
  if (!username.value && suggested) username.value = suggested;
} else {
  error.textContent = 'Open this page from the Server Monitor menu bar icon: choose “Create Login…”.';
  $<HTMLButtonElement>('submit').disabled = true;
}

const code = new URLSearchParams(location.search).get('e');
if (code && MESSAGES[code]) error.textContent = MESSAGES[code];

// Keep the fragment out of the address bar's history entry once we've read it.
if (token) history.replaceState(null, '', location.pathname + location.search);
