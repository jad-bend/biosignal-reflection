package edu.mit.media.palacewatch

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** After a restart of the watch, resume recording if it was recording before. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        if (context.getSharedPreferences(LoggerService.PREFS, Context.MODE_PRIVATE).getBoolean("recording", false)) {
            context.startForegroundService(Intent(context, LoggerService::class.java))
        }
    }
}
