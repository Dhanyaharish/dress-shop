// Shared login helpers used by login.html and admin.html.
// Only a salted hash of the password is saved on this phone/browser, never the password itself.
// The username is saved next to it. Older installs that have a password but no username still work:
// they log in with the password only until a username is set in the Account tab.

(function () {
  "use strict";

  var LOCK_KEY = "shopManagerLock.v1";   // { salt, hash, username }
  var AUTH_KEY = "shopManagerAuth";      // "1" while logged in (cleared when the tab closes)

  function getLock() {
    try { return JSON.parse(localStorage.getItem(LOCK_KEY)); } catch (e) { return null; }
  }

  function getUsername() {
    var l = getLock();
    return (l && l.username) || "";
  }

  // Password hashing needs a secure page (https or localhost).
  function canHash() {
    return !!(window.crypto && window.crypto.subtle && window.TextEncoder);
  }

  function toHex(buf) {
    return Array.from(new Uint8Array(buf)).map(function (b) {
      return b.toString(16).padStart(2, "0");
    }).join("");
  }

  function fromHex(h) {
    var a = new Uint8Array(h.length / 2);
    for (var i = 0; i < a.length; i++) a[i] = parseInt(h.substr(i * 2, 2), 16);
    return a;
  }

  function hashPassword(password, saltHex) {
    return window.crypto.subtle
      .importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"])
      .then(function (key) {
        return window.crypto.subtle.deriveBits(
          { name: "PBKDF2", salt: fromHex(saltHex), iterations: 100000, hash: "SHA-256" }, key, 256);
      })
      .then(toHex);
  }

  // Resolves true when the typed password is right. Resolves false if no password exists yet.
  function checkPassword(password) {
    var lock = getLock();
    if (!lock) return Promise.resolve(false);
    return hashPassword(password, lock.salt).then(function (h) { return h === lock.hash; });
  }

  // Checks username (when one is set) and password together.
  function checkLogin(username, password) {
    var lock = getLock();
    if (!lock) return Promise.resolve(false);
    var userOk = !lock.username ||
      lock.username.toLowerCase() === String(username || "").trim().toLowerCase();
    return checkPassword(password).then(function (passOk) { return userOk && passOk; });
  }

  // Saves a new password (replaces the old one). The username is kept unless a new one is given.
  function createLock(password, username) {
    var keep = username === undefined ? getUsername() : String(username).trim();
    var salt = toHex(window.crypto.getRandomValues(new Uint8Array(16)));
    return hashPassword(password, salt).then(function (hash) {
      localStorage.setItem(LOCK_KEY, JSON.stringify({ salt: salt, hash: hash, username: keep }));
    });
  }

  // Changes only the username. Returns false if there is no login yet or storage fails.
  function setUsername(username) {
    var lock = getLock();
    if (!lock) return false;
    lock.username = String(username || "").trim();
    try { localStorage.setItem(LOCK_KEY, JSON.stringify(lock)); return true; } catch (e) { return false; }
  }

  function isLoggedIn() {
    try { return sessionStorage.getItem(AUTH_KEY) === "1"; } catch (e) { return false; }
  }

  function setLoggedIn() {
    try { sessionStorage.setItem(AUTH_KEY, "1"); } catch (e) { /* checked by isLoggedIn */ }
  }

  function logout() {
    try { sessionStorage.removeItem(AUTH_KEY); } catch (e) { /* ignore */ }
    location.replace("login.html");
  }

  window.ShopAuth = {
    getLock: getLock,
    getUsername: getUsername,
    canHash: canHash,
    checkPassword: checkPassword,
    checkLogin: checkLogin,
    createLock: createLock,
    setUsername: setUsername,
    isLoggedIn: isLoggedIn,
    setLoggedIn: setLoggedIn,
    logout: logout
  };
})();