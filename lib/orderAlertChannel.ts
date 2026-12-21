import { Colors } from "../constants/theme";

/**
 * The Android notification channel order alerts arrive on. One definition,
 * used by the push setup in app/_layout.tsx and by the developer tools' test
 * notifications, so both always describe the same channel.
 *
 * The id ends in _v2 because Android fixes a channel's sound when it is
 * created: the original "orders" channel could never pick up
 * the order sound, only a channel with a new id does. The id must match
 * `defaultChannel` in app.config.js.
 *
 * The channel stores the sound by resource name ("order_chime"), not by
 * file. Replacing the sound therefore means replacing
 * assets/sounds/order_chime.* and keeping that name: every phone that
 * already has this channel then plays the new sound after the update, with
 * no new channel and no server change. A differently named file would need
 * a new channel id, and the server would have to send that id.
 */
export const ORDERS_CHANNEL_ID = "orders_v2";
export const ORDER_CHIME_SOUND = "order_chime.mp3";

type NotificationsModule = typeof import("expo-notifications");

export function ensureOrdersChannel(Notifications: NotificationsModule) {
  return Notifications.setNotificationChannelAsync(ORDERS_CHANNEL_ID, {
    name: "Order Alerts",
    importance: Notifications.AndroidImportance.MAX,
    vibrationPattern: [0, 250, 250, 250],
    lightColor: Colors.accent,
    sound: ORDER_CHIME_SOUND,
  });
}

/**
 * The quiet channel for news (approval, documents, profile changes). The
 * backend sends every rider push on orders_v2 today, so news plays the order
 * chime in the background; it exists so the backend can move news here
 * (channelId "general") without an app update. Default importance and the
 * phone's normal notification sound, never the order chime.
 */
export const GENERAL_CHANNEL_ID = "general";

export function ensureGeneralChannel(Notifications: NotificationsModule) {
  return Notifications.setNotificationChannelAsync(GENERAL_CHANNEL_ID, {
    name: "Updates",
    importance: Notifications.AndroidImportance.DEFAULT,
  });
}
