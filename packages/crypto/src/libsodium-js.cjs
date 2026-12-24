// libsodium's CommonJS build. Unlike the ES module it also holds the library
// compiled to plain JavaScript, which it falls back to when WebAssembly is
// missing. The package only hands this build out to `require` (web.ts).
module.exports = require("libsodium-wrappers-sumo");
