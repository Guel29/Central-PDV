package com.smartpdv.alarme

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        val prefs = context.getSharedPreferences(AlarmService.PREFS_NAME, Context.MODE_PRIVATE)
        if (prefs.getBoolean(AlarmService.KEY_RUNNING, true)) {
            ContextCompat.startForegroundService(context, Intent(context, AlarmService::class.java))
        }
    }
}
