package com.nearandnow.devicelock

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * The full-screen alert permission, for the order alert setup screen
 * (lib/alertSetup.ts).
 *
 * Since Android 14 "full screen notifications" is off by default for apps
 * that are not calling or alarm apps. Without it the ringing alert never
 * opens the lock-screen card (OrderAlertActivity) and is not pinned at the
 * top: it is only a normal heads-up notification, which still rings. The
 * shopkeeper app could not read this setting and asked the owner to tick it
 * by hand; NotificationManager.canUseFullScreenIntent() reads it.
 *
 * takeOpenRequest: whether the lock-screen card's "Open request" opened the
 * app since the last call (lib/offerRingAlert.ts parks it as a tap for Home).
 *
 * (The shopkeeper module's isInUse was unused and is not carried over.)
 */
class DeviceLockModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("NearNowDeviceLock")

    // True below Android 14, where the manifest permission is enough.
    Function("canUseFullScreenIntent") {
      if (Build.VERSION.SDK_INT < 34) return@Function true
      val context = appContext.reactContext ?: return@Function true
      val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      nm?.canUseFullScreenIntent() ?: true
    }

    // True once after "Open request" on the lock-screen card
    // (OrderAlertActivity), which opens the app without a notification press.
    Function("takeOpenRequest") {
      val requested = OrderAlertActivity.openRequested
      OrderAlertActivity.openRequested = false
      requested
    }

    // The system page for this app's full-screen permission. It needs the
    // package as the intent's data, which Linking.sendIntent cannot set.
    Function("openFullScreenIntentSettings") {
      val context = appContext.reactContext ?: return@Function false
      if (Build.VERSION.SDK_INT < 34) return@Function false
      try {
        val intent = Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT)
          .setData(Uri.parse("package:" + context.packageName))
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
        true
      } catch (e: Exception) {
        false
      }
    }
  }
}
