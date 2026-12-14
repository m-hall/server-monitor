'use strict';

const MESSAGES = {
  wrong: 'The current password is incorrect.',
  username: 'Enter a username (up to 100 characters, no line breaks).',
  short: 'The new password must be at least 12 characters.',
  long: 'The new password is too long (1024 characters at most).',
  mismatch: "The new passwords don't match.",
  locked: 'Too many attempts. Wait a moment and try again.',
};

const query = new URLSearchParams(location.search);

if (query.get('ok') === '1') {
  document.getElementById('account-form').hidden = true;
  document.getElementById('done').hidden = false;
} else {
  const code = query.get('e');
  if (code && MESSAGES[code]) document.getElementById('error').textContent = MESSAGES[code];
  // the CSRF token and current username come from the signed-in session
  fetch('/api/me', { credentials: 'same-origin' })
    .then((res) => (res.ok ? res.json() : Promise.reject(new Error('signed out'))))
    .then((me) => {
      document.getElementById('csrf').value = me.csrf;
      document.getElementById('username').value = me.username;
    })
    .catch(() => { location.href = '/'; });
}
