package local.agentconsole

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.provider.Settings
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import android.view.Gravity
import android.view.MotionEvent
import android.view.WindowManager
import android.widget.TextView

internal const val EXTRA_OPEN_JARVIS_TAB = "open_jarvis_tab"
internal const val EXTRA_OPEN_JARVIS_TASK_ID = "open_jarvis_task_id"
private const val OVERLAY_CHANNEL_ID = "jarvis_overlay_keepalive"
private const val OVERLAY_NOTIF_ID = 42862

/**
 * Permission-free Quick Settings pull-down tile (M3-05, W-02):
 * Works reliably on all Android OEMs (MIUI/ColorOS/OriginOS/HarmonyOS) without SYSTEM_ALERT_WINDOW.
 */
class JarvisQuickSettingsTileService : TileService() {
    override fun onStartListening() {
        super.onStartListening()
        qsTile?.apply {
            state = Tile.STATE_ACTIVE
            label = "Jarvis 助理"
            if (Build.VERSION.SDK_INT >= 29) subtitle = "秒开对话/识图"
            updateTile()
        }
    }

    override fun onClick() {
        super.onClick()
        val launchNow = Runnable {
            val launch = Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_OPEN_JARVIS_TAB, true)
            }
            if (Build.VERSION.SDK_INT >= 34) {
                val pi = PendingIntent.getActivity(
                    this,
                    42861,
                    launch,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
                startActivityAndCollapse(pi)
            } else {
                @Suppress("DEPRECATION")
                startActivityAndCollapse(launch)
            }
        }
        if (isLocked) {
            unlockAndRun(launchNow)
        } else {
            launchNow.run()
        }
    }
}

/**
 * Optional draggable floating edge handle (SYSTEM_ALERT_WINDOW, M3-05, W-02) with
 * compliant low-distraction foreground service notification.
 */
class JarvisOverlayBubbleService : Service() {
    private var wm: WindowManager? = null
    private var edgeView: TextView? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        if (!Settings.canDrawOverlays(this)) {
            stopSelf()
            return
        }
        ensureOverlayChannel()
        startForeground(OVERLAY_NOTIF_ID, buildQuietNotification())
        attachEdgeBar()
    }

    override fun onDestroy() {
        edgeView?.let { runCatching { wm?.removeView(it) } }
        edgeView = null
        super.onDestroy()
    }

    private fun ensureOverlayChannel() {
        val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val ch = NotificationChannel(
            OVERLAY_CHANNEL_ID,
            "Jarvis 屏边快捷条",
            NotificationManager.IMPORTANCE_MIN
        ).apply {
            description = "开启屏边快捷唤起条时的低打扰保活通知"
            setShowBadge(false)
        }
        mgr.createNotificationChannel(ch)
    }

    private fun buildQuietNotification(): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra(EXTRA_OPEN_JARVIS_TAB, true)
        }
        val pi = PendingIntent.getActivity(
            this,
            OVERLAY_NOTIF_ID,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return Notification.Builder(this, OVERLAY_CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("Jarvis 屏边快捷条已就绪")
            .setContentText("轻点屏边胶囊或本通知随时唤起 Jarvis")
            .setContentIntent(pi)
            .setOngoing(true)
            .build()
    }

    private fun attachEdgeBar() {
        val manager = getSystemService(Context.WINDOW_SERVICE) as? WindowManager ?: return
        wm = manager
        val density = resources.displayMetrics.density
        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.END or Gravity.CENTER_VERTICAL
            x = (4 * density).toInt()
            y = 0
        }

        val pill = TextView(this).apply {
            text = "J"
            textSize = 13f
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER
            val padH = (10 * density).toInt()
            val padV = (14 * density).toInt()
            setPadding(padH, padV, padH, padV)
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#E6161B26"))
                cornerRadius = 18 * density
                setStroke((1 * density).toInt(), Color.parseColor("#6693C5FD"))
            }
        }

        var startY = 0
        var touchY = 0f
        var moved = false
        pill.setOnTouchListener { _, event ->
            when (event.action) {
                MotionEvent.ACTION_DOWN -> {
                    startY = params.y
                    touchY = event.rawY
                    moved = false
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dy = (event.rawY - touchY).toInt()
                    if (kotlin.math.abs(dy) > 8) moved = true
                    params.y = startY + dy
                    runCatching { manager.updateViewLayout(pill, params) }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (!moved) {
                        val launch = Intent(this, MainActivity::class.java).apply {
                            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                            putExtra(EXTRA_OPEN_JARVIS_TAB, true)
                        }
                        startActivity(launch)
                    }
                    true
                }
                else -> false
            }
        }

        runCatching {
            manager.addView(pill, params)
            edgeView = pill
        }
    }

    companion object {
        fun canDrawOverlay(context: Context): Boolean = Settings.canDrawOverlays(context)

        fun openOverlayPermissionSettings(context: Context) {
            val intent = Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:${context.packageName}")
            ).apply { flags = Intent.FLAG_ACTIVITY_NEW_TASK }
            context.startActivity(intent)
        }

        fun openBatteryOptimizationSettings(context: Context) {
            val intent = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK
            }
            runCatching { context.startActivity(intent) }
        }

        fun start(context: Context) {
            if (!canDrawOverlay(context)) return
            val intent = Intent(context, JarvisOverlayBubbleService::class.java)
            context.startForegroundService(intent)
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, JarvisOverlayBubbleService::class.java))
        }
    }
}
