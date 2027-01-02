const ReactNativeEnvironment = require("@react-native/jest-preset/jest/react-native-env");
const WebSocket = require("ws");

// 使用 Node 的真实网络访问隔离的 Host。Use real Node transports for the isolated Host.
module.exports = class ContinuityEnvironment extends ReactNativeEnvironment {
  handleTestEvent(event) {
    if (event.name !== "run_start") return;
    for (const [name, value] of Object.entries({
      fetch,
      Headers,
      Request,
      Response,
      WebSocket,
      AbortController,
      AbortSignal,
    })) {
      Object.defineProperty(this.global, name, { configurable: true, writable: true, value });
    }
  }
};
