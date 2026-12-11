package edu.mit.media.palacewatch

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import java.io.BufferedWriter
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Logs the watch's sensors to CSV files on the watch, one file per sensor per hour:
 *   <app files>/<pid>/<sensor>_<yyyy-MM-dd_HH>.csv     (tools/pull_watch.py copies them off)
 * Columns start with t, unix time in milliseconds. The format is memory-palace/docs/WATCH_FORMAT.md.
 *
 *   hr       t,bpm,status          Android heart-rate sensor, about 1 per second; status -1 = no skin contact
 *   ppg      t,ppg,ppg_b,ppg_c,aux_a,aux_b,flag
 *                                  Samsung's raw heart-rate sensor (com.samsung.sensor.hr_raw), 25 per second.
 *                                  Its values are integers stored in the float slots; see WATCH_FORMAT.md.
 *   accel    t,x,y,z               m/s², 25 per second
 *   offbody  t,on_wrist            1 worn, 0 not worn
 *   steps    t,steps_since_boot
 *
 * Runs as a foreground "health" service with a partial wake lock: the raw sensor only buffers about 24 s
 * on the sensor hub, so letting the CPU sleep would lose PPG.
 */
class LoggerService : Service(), SensorEventListener {
    companion object {
        const val PREFS = "palace"
        const val CHANNEL = "logging"
        @Volatile var running = false
        @Volatile var latestHr = 0f
        @Volatile var onWrist = -1
        @Volatile var rows = 0L

        fun dir(context: Context, pid: String) = File(context.getExternalFilesDir(null), pid)
    }

    private lateinit var thread: HandlerThread
    private lateinit var handler: Handler
    private lateinit var wake: PowerManager.WakeLock
    private val writers = mutableMapOf<String, Pair<String, BufferedWriter>>()  // sensor -> (hour, writer)
    private val hourFormat = SimpleDateFormat("yyyy-MM-dd_HH", Locale.US)
    private var pid = "P00"
    private var offsetMs = 0L

    private val headers = mapOf(
        "hr" to "t,bpm,status",
        "ppg" to "t,ppg,ppg_b,ppg_c,aux_a,aux_b,flag",
        "accel" to "t,x,y,z",
        "offbody" to "t,on_wrist",
        "steps" to "t,steps_since_boot",
    )

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Recording", NotificationManager.IMPORTANCE_LOW))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (running) return START_STICKY
        pid = getSharedPreferences(PREFS, MODE_PRIVATE).getString("pid", "P00") ?: "P00"
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val n = Notification.Builder(this, CHANNEL).setContentTitle("Recording ($pid)").setContentText("Body sensors are being saved on the watch")
            .setSmallIcon(android.R.drawable.ic_media_play).setOngoing(true).setContentIntent(open).build()
        startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_HEALTH)

        wake = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "palace:logging")
        wake.acquire()
        thread = HandlerThread("sensors").apply { start() }
        handler = Handler(thread.looper)
        offsetMs = System.currentTimeMillis() - SystemClock.elapsedRealtime()

        val m = getSystemService(SensorManager::class.java)
        val all = m.getSensorList(Sensor.TYPE_ALL)
        fun reg(s: Sensor?, periodUs: Int) { if (s != null) m.registerListener(this, s, periodUs, handler) }
        reg(m.getDefaultSensor(Sensor.TYPE_HEART_RATE), 1_000_000)
        reg(all.firstOrNull { it.stringType == "com.samsung.sensor.hr_raw" }, 40_000)
        reg(m.getDefaultSensor(Sensor.TYPE_ACCELEROMETER), 40_000)
        reg(m.getDefaultSensor(Sensor.TYPE_LOW_LATENCY_OFFBODY_DETECT), SensorManager.SENSOR_DELAY_NORMAL)
        reg(m.getDefaultSensor(Sensor.TYPE_STEP_COUNTER), SensorManager.SENSOR_DELAY_NORMAL)

        handler.postDelayed(object : Runnable {  // write to disk every 10 s
            override fun run() { flush(); handler.postDelayed(this, 10_000) }
        }, 10_000)
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putBoolean("recording", true).apply()
        running = true
        return START_STICKY  // restarted by the system if it is killed
    }

    override fun onDestroy() {
        running = false
        if (::thread.isInitialized) {
            getSystemService(SensorManager::class.java).unregisterListener(this)
            handler.post { writers.values.forEach { it.second.close() }; writers.clear() }
            thread.quitSafely()
        }
        if (::wake.isInitialized && wake.isHeld) wake.release()
        super.onDestroy()
    }

    private fun flush() = writers.values.forEach { it.second.flush() }

    private fun write(sensor: String, t: Long, line: String) {
        val hour = hourFormat.format(Date(t))
        val cur = writers[sensor]
        val w = if (cur != null && cur.first == hour) cur.second else {
            cur?.second?.close()
            val d = dir(this, pid).apply { mkdirs() }
            val f = File(d, "${sensor}_$hour.csv")
            val fresh = !f.exists()
            val bw = java.io.FileWriter(f, true).buffered()  // append: a restart within the hour continues the file
            if (fresh) { bw.write(headers.getValue(sensor)); bw.newLine() }
            writers[sensor] = hour to bw
            bw
        }
        w.write(t.toString()); w.write(","); w.write(line); w.newLine()
        rows++
    }

    override fun onSensorChanged(e: SensorEvent) {
        val t = e.timestamp / 1_000_000 + offsetMs
        val v = e.values
        when {
            e.sensor.type == Sensor.TYPE_HEART_RATE -> {
                latestHr = v[0]
                write("hr", t, "${v[0]},${if (e.accuracy == SensorManager.SENSOR_STATUS_NO_CONTACT) -1 else e.accuracy}")
            }
            e.sensor.stringType == "com.samsung.sensor.hr_raw" -> {
                fun slot(i: Int) = if (i < v.size) java.lang.Float.floatToRawIntBits(v[i]) else 0
                write("ppg", t, "${slot(5)},${slot(1)},${slot(4)},${slot(6)},${slot(8)},${slot(0)}")
            }
            e.sensor.type == Sensor.TYPE_ACCELEROMETER -> write("accel", t, "${v[0]},${v[1]},${v[2]}")
            e.sensor.type == Sensor.TYPE_LOW_LATENCY_OFFBODY_DETECT -> {
                onWrist = v[0].toInt()
                write("offbody", t, onWrist.toString())
            }
            e.sensor.type == Sensor.TYPE_STEP_COUNTER -> write("steps", t, v[0].toLong().toString())
        }
    }

    override fun onAccuracyChanged(sensor: Sensor, accuracy: Int) {}
}
