package edu.mit.media.palacewatch

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Stop recording from a computer, whatever the watch screen is doing:
 *   adb shell am broadcast -n edu.mit.media.palacewatch/.ControlReceiver -a edu.mit.media.palacewatch.STOP
 * (Starting goes through MainActivity: Android does not let a broadcast start a foreground service.)
 */
class ControlReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == "edu.mit.media.palacewatch.STOP") {
            context.stopService(Intent(context, LoggerService::class.java))
            context.getSharedPreferences(LoggerService.PREFS, Context.MODE_PRIVATE).edit().putBoolean("recording", false).apply()
            resultData = "stopped"
        }
    }
}
