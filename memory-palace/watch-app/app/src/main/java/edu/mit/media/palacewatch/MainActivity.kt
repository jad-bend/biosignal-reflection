package edu.mit.media.palacewatch

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

/**
 * Start/stop screen. Researchers can also set it up over adb:
 *   adb shell am start -n edu.mit.media.palacewatch/.MainActivity --es pid P01 --ez start true
 *   adb shell am broadcast -n edu.mit.media.palacewatch/.ControlReceiver -a edu.mit.media.palacewatch.STOP
 */
class MainActivity : Activity() {
    private lateinit var status: TextView
    private lateinit var button: Button
    private val ui = Handler(Looper.getMainLooper())

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        status = TextView(this).apply { gravity = Gravity.CENTER; textSize = 13f }
        button = Button(this).apply { setOnClickListener { if (LoggerService.running) stop() else start() } }
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER; setPadding(24, 24, 24, 24)
            addView(status); addView(button)
        })
        val perms = mutableListOf(Manifest.permission.BODY_SENSORS, Manifest.permission.ACTIVITY_RECOGNITION)
        if (Build.VERSION.SDK_INT >= 33) perms += Manifest.permission.POST_NOTIFICATIONS
        if (Build.VERSION.SDK_INT >= 36) perms += "android.permission.health.READ_HEART_RATE"
        requestPermissions(perms.toTypedArray(), 1)
        handle(intent)
        refresh()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    private fun handle(i: Intent?) {
        i?.getStringExtra("pid")?.let { getSharedPreferences(LoggerService.PREFS, MODE_PRIVATE).edit().putString("pid", it).apply() }
        if (i?.getBooleanExtra("start", false) == true) start()
        if (i?.getBooleanExtra("stop", false) == true) stop()
    }

    private fun start() {
        startForegroundService(Intent(this, LoggerService::class.java))
        ui.postDelayed({ refresh() }, 500)
    }

    private fun stop() {
        stopService(Intent(this, LoggerService::class.java))
        getSharedPreferences(LoggerService.PREFS, MODE_PRIVATE).edit().putBoolean("recording", false).apply()
        ui.postDelayed({ refresh() }, 500)
    }

    private fun refresh() {
        val pid = getSharedPreferences(LoggerService.PREFS, MODE_PRIVATE).getString("pid", "P00")
        status.text = if (LoggerService.running) {
            val wrist = when (LoggerService.onWrist) { 1 -> "on wrist"; 0 -> "NOT on wrist"; else -> "wrist ?" }
            "Recording · $pid\n${LoggerService.latestHr.toInt()} bpm · $wrist\n${LoggerService.rows} rows saved"
        } else "Not recording · $pid"
        button.text = if (LoggerService.running) "Stop" else "Start"
    }

    override fun onResume() {
        super.onResume()
        ui.post(object : Runnable {
            override fun run() { refresh(); ui.postDelayed(this, 2000) }
        })
    }

    override fun onPause() {
        ui.removeCallbacksAndMessages(null)
        super.onPause()
    }
}
