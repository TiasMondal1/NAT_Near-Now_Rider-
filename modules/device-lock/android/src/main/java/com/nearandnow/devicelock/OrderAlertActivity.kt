package com.nearandnow.devicelock

import android.app.Activity
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

/**
 * Delivery-request card over the lock screen, like an incoming call. Ported
 * from the shopkeeper app (5e9b11a) with the rider's words and colour.
 *
 * Android opens it from the ringing request notification's full-screen
 * intent when the phone is locked or the screen is off. (When the phone is
 * unlocked and in use, Android does not open it: it pins the notification at
 * the top of the screen instead.)
 *
 * It shows only the request line the lock-screen notification already
 * shows. "Open request" asks for the unlock (PIN, pattern, fingerprint) and
 * then opens the app on Home, where the request is waiting. The app itself is
 * never shown over the lock screen. The card closes itself once the ringing
 * notification is gone (answered, taken by another rider, or it timed out).
 */
class OrderAlertActivity : Activity() {
  companion object {
    /**
     * Set by "Open request", read once by the app when it comes to the front
     * (DeviceLockModule.takeOpenRequest, lib/offerRingAlert.ts), so a warm
     * app brings Home forward like a tap on the ringing notification does.
     */
    @Volatile
    @JvmStatic
    var openRequested = false
  }

  private val handler = Handler(Looper.getMainLooper())
  private var title: TextView? = null
  private var body: TextView? = null

  private val watch = object : Runnable {
    override fun run() {
      val ring = findRing()
      if (ring == null) {
        finish()
        return
      }
      showText(ring)
      handler.postDelayed(this, 1500L)
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (Build.VERSION.SDK_INT >= 27) {
      setShowWhenLocked(true)
      setTurnScreenOn(true)
    }
    setContentView(buildView())
  }

  override fun onResume() {
    super.onResume()
    handler.removeCallbacks(watch)
    handler.post(watch)
  }

  override fun onPause() {
    super.onPause()
    handler.removeCallbacks(watch)
  }

  override fun onNewIntent(intent: Intent?) {
    super.onNewIntent(intent)
    findRing()?.let { showText(it) }
  }

  @Deprecated("Back closes the card; the notification keeps ringing.")
  override fun onBackPressed() {
    finish()
  }

  /** The ringing request notification (channel orders_ring_v1), if it is still up. */
  private fun findRing(): Notification? {
    return try {
      val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      nm.activeNotifications.firstOrNull { sbn ->
        Build.VERSION.SDK_INT >= 26 && (sbn.notification.channelId ?: "").startsWith("orders_ring")
      }?.notification
    } catch (e: Exception) {
      null
    }
  }

  private fun showText(n: Notification) {
    val t = n.extras?.getCharSequence(Notification.EXTRA_TITLE)
    val b = n.extras?.getCharSequence(Notification.EXTRA_TEXT)
    if (!t.isNullOrBlank()) title?.text = t
    body?.text = b ?: ""
    body?.visibility = if (b.isNullOrBlank()) View.GONE else View.VISIBLE
  }

  private fun openRequest() {
    val keyguard = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
    if (keyguard != null && keyguard.isKeyguardLocked && Build.VERSION.SDK_INT >= 26) {
      keyguard.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
        override fun onDismissSucceeded() {
          launchApp()
        }
      })
    } else {
      launchApp()
    }
  }

  private fun launchApp() {
    val launch = packageManager.getLaunchIntentForPackage(packageName)
    if (launch != null) {
      openRequested = true
      launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
      startActivity(launch)
    }
    finish()
  }

  private fun dp(v: Int): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

  private fun pill(color: Int): GradientDrawable =
    GradientDrawable().apply {
      setColor(color)
      cornerRadius = dp(28).toFloat()
    }

  private fun buildView(): View {
    // The rider app's accent (constants/theme.ts Colors.accent).
    val accent = Color.parseColor("#E85D0F")
    val root = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER
      setBackgroundColor(Color.parseColor("#F2111111"))
      setPadding(dp(28), dp(48), dp(28), dp(48))
    }
    val label = TextView(this).apply {
      text = "NEAR & NOW · NEW DELIVERY REQUEST"
      setTextColor(accent)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
      typeface = Typeface.DEFAULT_BOLD
      letterSpacing = 0.08f
      gravity = Gravity.CENTER
    }
    title = TextView(this).apply {
      text = "New delivery request"
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 26f)
      typeface = Typeface.DEFAULT_BOLD
      gravity = Gravity.CENTER
      setPadding(0, dp(16), 0, dp(8))
    }
    body = TextView(this).apply {
      setTextColor(Color.parseColor("#DDDDDD"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
      gravity = Gravity.CENTER
      visibility = View.GONE
    }
    val open = Button(this).apply {
      text = "Open request"
      isAllCaps = false
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
      typeface = Typeface.DEFAULT_BOLD
      background = pill(accent)
      setOnClickListener { openRequest() }
    }
    val later = Button(this).apply {
      text = "Later"
      isAllCaps = false
      setTextColor(Color.parseColor("#BBBBBB"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
      background = pill(Color.parseColor("#333333"))
      setOnClickListener { finish() }
    }
    val hint = TextView(this).apply {
      text = "Unlock to see the pickup and drop and accept. You can also answer from the notification."
      setTextColor(Color.parseColor("#999999"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
      gravity = Gravity.CENTER
      setPadding(0, dp(20), 0, 0)
    }
    root.addView(label)
    root.addView(title)
    root.addView(body)
    root.addView(open, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(56)).apply { topMargin = dp(36) })
    root.addView(later, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(52)).apply { topMargin = dp(12) })
    root.addView(hint)
    return root
  }
}
