// The two pages a person sees while connecting ChatGPT or Claude: log in with an emailed code, then
// approve the app. Plain HTML with one same-origin script (no inline script, so the CSP can forbid
// it). Both pages carry the signed authorization request in their query string and hand it back to
// better-auth, which resumes the OAuth flow.

export const PAGE_SCRIPT_PATH = '/auth/pages.js'

export const PAGE_CSP = [
  'default-src \'none\'',
  'script-src \'self\'',
  'style-src \'unsafe-inline\'',
  'connect-src \'self\'',
  'form-action \'self\'',
  'frame-ancestors \'none\'',
  'base-uri \'none\''
].join('; ')

const STYLE = `
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1d2330; }
  h1 { font-size: 1.35rem; margin-bottom: .25rem; }
  label { display: block; margin: 1rem 0 .25rem; font-weight: 600; }
  input { width: 100%; box-sizing: border-box; font: inherit; padding: .5rem; border: 1px solid #9aa3b5; border-radius: 6px; }
  button { font: inherit; margin-top: 1rem; padding: .5rem 1rem; border-radius: 6px; border: 1px solid #2d5bd3; background: #2d5bd3; color: #fff; cursor: pointer; }
  button.secondary { background: #fff; color: #2d5bd3; }
  .note { color: #535d72; font-size: .9rem; }
  .error { color: #b3261e; }
  [hidden] { display: none !important; }
`

function page(title: string, kind: 'login' | 'consent', body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title}</title>
<style>${STYLE}</style>
</head>
<body data-page="${kind}">
${body}
<p id="error" class="error" role="alert" hidden></p>
<script src="${PAGE_SCRIPT_PATH}"></script>
</body>
</html>
`
}

export function loginPageHtml(): string {
  return page('Log in', 'login', `<h1>Log in to Homes by Rocco</h1>
<p class="note">Only invited addresses can log in. We email you a 6-digit code.</p>
<form id="email-form">
  <label for="email">Email address</label>
  <input id="email" name="email" type="email" autocomplete="email" required>
  <button type="submit">Send code</button>
</form>
<form id="code-form" hidden>
  <p class="note" id="sent-note">If this address is invited, a code is on its way. It expires in 5 minutes.</p>
  <label for="code">Code</label>
  <input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required>
  <button type="submit">Log in</button>
  <button type="button" class="secondary" id="restart">Use another address</button>
</form>`)
}

export function consentPageHtml(): string {
  return page('Allow access', 'consent', `<h1>Allow <span id="client-name">this app</span> to use Homes by Rocco?</h1>
<p>It will be able to search homes and estimate payments for you, and see the email address you log in with.</p>
<p class="note">After you allow it, you are sent back to <strong id="redirect-host">the app</strong>.</p>
<p class="note" id="loopback-warning" hidden>This app runs on your own computer. Only allow it if you just started connecting it yourself.</p>
<button type="button" id="allow">Allow</button>
<button type="button" class="secondary" id="deny">Cancel</button>`)
}

// Served at PAGE_SCRIPT_PATH. Runs in the browser; kept dependency-free.
export const PAGE_SCRIPT = String.raw`(function () {
  'use strict'
  var API = '/api/auth'
  var oauthQuery = window.location.search.replace(/^\?/, '')
  var errorBox = document.getElementById('error')

  function showError(message) {
    errorBox.textContent = message
    errorBox.hidden = false
  }
  function clearError() { errorBox.hidden = true }

  function post(path, body) {
    return fetch(API + path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (res) {
      return res.json().catch(function () { return {} }).then(function (data) {
        if (!res.ok) throw new Error((data && (data.message || data.error_description || data.error)) || ('Request failed (' + res.status + ')'))
        return data
      })
    })
  }

  function follow(data) {
    if (data && typeof data.url === 'string') { window.location.assign(data.url); return }
    showError('Logged in, but the app did not answer. Start connecting again from ChatGPT or Claude.')
  }

  if (!oauthQuery || oauthQuery.indexOf('sig=') === -1) {
    showError('Start from ChatGPT or Claude: this page only works as part of connecting an app.')
  }

  if (document.body.dataset.page === 'login') {
    var emailForm = document.getElementById('email-form')
    var codeForm = document.getElementById('code-form')
    var emailInput = document.getElementById('email')
    var codeInput = document.getElementById('code')
    emailForm.addEventListener('submit', function (event) {
      event.preventDefault()
      clearError()
      post('/email-otp/send-verification-otp', { email: emailInput.value.trim(), type: 'sign-in' })
        .then(function () {
          emailForm.hidden = true
          codeForm.hidden = false
          codeInput.focus()
        })
        .catch(function (error) { showError(error.message) })
    })
    codeForm.addEventListener('submit', function (event) {
      event.preventDefault()
      clearError()
      post('/sign-in/email-otp', { email: emailInput.value.trim(), otp: codeInput.value.trim(), oauth_query: oauthQuery })
        .then(follow)
        .catch(function () { showError('That code did not work. Check it, or ask for a new one.') })
    })
    document.getElementById('restart').addEventListener('click', function () {
      clearError()
      codeForm.hidden = true
      emailForm.hidden = false
      codeInput.value = ''
    })
  }

  if (document.body.dataset.page === 'consent') {
    var params = new URLSearchParams(oauthQuery)
    try {
      var redirect = new URL(params.get('redirect_uri') || '')
      document.getElementById('redirect-host').textContent = redirect.host
      if (redirect.hostname === 'localhost' || redirect.hostname === '127.0.0.1' || redirect.hostname === '[::1]') {
        document.getElementById('loopback-warning').hidden = false
      }
    } catch (e) { /* the server rejects a bad redirect anyway */ }
    var clientId = params.get('client_id')
    if (clientId) {
      fetch(API + '/oauth2/public-client?client_id=' + encodeURIComponent(clientId), { credentials: 'same-origin' })
        .then(function (res) { return res.ok ? res.json() : null })
        .then(function (client) {
          if (client && typeof client.client_name === 'string' && client.client_name) {
            document.getElementById('client-name').textContent = client.client_name
          }
        })
        .catch(function () {})
    }
    function decide(accept) {
      clearError()
      post('/oauth2/consent', { accept: accept, oauth_query: oauthQuery })
        .then(follow)
        .catch(function (error) { showError(error.message) })
    }
    document.getElementById('allow').addEventListener('click', function () { decide(true) })
    document.getElementById('deny').addEventListener('click', function () { decide(false) })
  }
})()
`
