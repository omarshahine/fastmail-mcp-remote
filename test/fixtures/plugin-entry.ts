// Worker tests do not install the plugin's optional OpenClaw peer dependency.
// Keep the entry definition intact so tests exercise the real register method.
export const definePluginEntry = <T>(entry: T): T => entry;
