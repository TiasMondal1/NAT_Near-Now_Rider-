// App entry (package.json "main"). The background tasks are defined here,
// in the global scope and before expo-router's entry, because a task that
// starts the app headless (a data-only push, a location update after the app
// was killed) runs without any screen: a definition inside a route's imports
// would not exist yet.
import "./lib/backgroundNotifications";
import "./lib/backgroundLocationTask";
import "expo-router/entry";
