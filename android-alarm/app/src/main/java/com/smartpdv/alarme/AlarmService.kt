package com.smartpdv.alarme

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import androidx.core.app.NotificationCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import kotlin.math.PI
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin

class AlarmService : Service() {

    companion object {
        const val PREFS_NAME = "smartpdv_alarm_prefs"
        const val KEY_URL = "central_url"
        const val KEY_RUNNING = "service_running"
        const val ACTION_STATUS = "com.smartpdv.alarme.STATUS"
        const val EXTRA_STATUS = "status_text"
        const val EXTRA_RINGING = "is_ringing"

        private const val CHANNEL_SERVICE = "smartpdv_service_channel"
        private const val CHANNEL_URGENCY = "smartpdv_urgency_channel"
        private const val NOTIF_SERVICE_ID = 1001
        private const val NOTIF_URGENCY_ID = 1002
    }

    private val handler = Handler(Looper.getMainLooper())
    private val client = OkHttpClient.Builder()
        .pingInterval(15, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    private var webSocket: WebSocket? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var sirenTrack: AudioTrack? = null
    private var isRinging = false
    private var isStopped = false
    private var currentStatus = "Conectando à Central..."

    private val reconnectRunnable = Runnable { connectWebSocket() }
    private val pingRunnable = object : Runnable {
        override fun run() {
            webSocket?.send("""{"type":"ping"}""")
            if (!isStopped) handler.postDelayed(this, 15_000L)
        }
    }

    override fun onCreate() {
        super.onCreate()
        createChannels()
        acquireWakeLock()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        isStopped = false
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit().putBoolean(KEY_RUNNING, true).apply()

        val notification = buildServiceNotification("Conectando à Central na rede local...")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_SERVICE_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIF_SERVICE_ID, notification)
        }

        connectWebSocket()
        return START_STICKY
    }

    override fun onDestroy() {
        isStopped = true
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit().putBoolean(KEY_RUNNING, false).apply()
        handler.removeCallbacksAndMessages(null)
        stopSiren()
        webSocket?.close(1000, "Encerrado pelo usuário")
        webSocket = null
        releaseWakeLock()
        broadcastStatus("Alarme parado", false)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun acquireWakeLock() {
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "SmartPDV::LocalAlarmLock").apply {
            setReferenceCounted(false)
            acquire()
        }
    }

    private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Exception) {
        }
    }

    private fun buildWsUrl(): String {
        val raw = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
            .getString(KEY_URL, "http://192.168.1.10:3000")
            ?.trim()
            ?.trimEnd('/')
            ?: "http://192.168.1.10:3000"

        val normalized = when {
            raw.startsWith("https://") -> raw.replaceFirst("https://", "wss://")
            raw.startsWith("http://") -> raw.replaceFirst("http://", "ws://")
            raw.startsWith("wss://") || raw.startsWith("ws://") -> raw
            else -> "ws://$raw"
        }
        return if (normalized.endsWith("/dashboard")) normalized else "$normalized/dashboard"
    }

    private fun connectWebSocket() {
        if (isStopped) return
        handler.removeCallbacks(reconnectRunnable)
        handler.removeCallbacks(pingRunnable)
        webSocket?.cancel()

        val wsUrl = buildWsUrl()
        val request = try {
            Request.Builder().url(wsUrl).build()
        } catch (_: Exception) {
            updateServiceStatus("Endereço inválido: $wsUrl", false)
            return
        }

        updateServiceStatus("Conectando a $wsUrl...", false)
        webSocket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(ws: WebSocket, response: Response) {
                ws.send("""{"type":"hello","name":"Celular APK","deviceType":"mobile","control":false,"alarmActive":true}""")
                handler.post {
                    updateServiceStatus("Conectado · Aguardando chamados dos caixas", false)
                    handler.postDelayed(pingRunnable, 15_000L)
                }
            }

            override fun onMessage(ws: WebSocket, text: String) {
                handler.post { handleServerMessage(text) }
            }

            override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) {
                handler.post {
                    stopSiren()
                    updateServiceStatus("Reconectando à Central...", false)
                    if (!isStopped) handler.postDelayed(reconnectRunnable, 3_000L)
                }
            }

            override fun onClosed(ws: WebSocket, code: Int, reason: String) {
                handler.post {
                    stopSiren()
                    if (!isStopped) {
                        updateServiceStatus("Reconectando à Central...", false)
                        handler.postDelayed(reconnectRunnable, 3_000L)
                    }
                }
            }
        })
    }

    private fun handleServerMessage(raw: String) {
        try {
            val json = JSONObject(raw)
            val type = json.optString("type")
            if (type == "alarm_test") {
                startSiren("TESTE DE ALARME")
                handler.postDelayed({ stopSiren() }, 2500L)
                return
            }
            if (type != "state") return

            val pdvs = json.optJSONArray("pdvs") ?: return
            val pendingLabels = mutableListOf<String>()
            for (i in 0 until pdvs.length()) {
                val p = pdvs.getJSONObject(i)
                if (p.optBoolean("online") && p.optBoolean("pending")) {
                    val num = p.optInt("number")
                    pendingLabels.add("PDV %02d".format(num))
                }
            }

            if (pendingLabels.isNotEmpty()) {
                val summary = pendingLabels.joinToString(", ")
                startSiren(summary)
                updateServiceStatus("URGÊNCIA: $summary precisa de liberação!", true)
            } else {
                stopSiren()
                updateServiceStatus("Conectado · Aguardando chamados dos caixas", false)
            }
        } catch (_: Exception) {
        }
    }

    private fun startSiren(pdvSummary: String) {
        showUrgencyNotification(pdvSummary)
        if (isRinging) return
        isRinging = true
        startVibration()

        try {
            val sampleRate = 22050
            val pcm = buildSirenPcm(sampleRate)
            val attrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ALARM)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
            val format = AudioFormat.Builder()
                .setSampleRate(sampleRate)
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                .build()

            val track = AudioTrack.Builder()
                .setAudioAttributes(attrs)
                .setAudioFormat(format)
                .setTransferMode(AudioTrack.MODE_STATIC)
                .setBufferSizeInBytes(pcm.size * 2)
                .build()

            track.write(pcm, 0, pcm.size)
            track.setLoopPoints(0, pcm.size, -1)
            track.play()
            sirenTrack = track
        } catch (_: Exception) {
        }
    }

    private fun stopSiren() {
        isRinging = false
        try {
            sirenTrack?.stop()
            sirenTrack?.release()
        } catch (_: Exception) {
        }
        sirenTrack = null
        stopVibration()
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.cancel(NOTIF_URGENCY_ID)
    }

    private fun buildSirenPcm(sampleRate: Int): ShortArray {
        val stepSec = 0.16
        val steps = 12
        val total = (sampleRate * stepSec * steps).toInt()
        val out = ShortArray(total)
        var phase = 0.0
        for (i in 0 until total) {
            val t = i.toDouble() / sampleRate
            val stepIdx = (t / stepSec).toInt()
            val localT = t - stepIdx * stepSec
            val progress = localT / stepSec
            if (stepIdx == 6 || stepIdx == 11) {
                out[i] = 0
                continue
            }
            val isHigh = stepIdx % 2 == 1
            val freq = if (isHigh) 1640.0 - 180.0 * progress else 960.0 + 260.0 * progress
            phase += 2.0 * PI * freq / sampleRate
            val raw = 0.65 * sin(phase) + 0.24 * sin(2.0 * phase) + 0.11 * sin(3.0 * phase)
            val env = min(1.0, localT * 80.0) * max(0.0, 1.0 - max(0.0, (progress - 0.85) / 0.15))
            out[i] = (raw * env * 30000.0).roundToInt().coerceIn(-32767, 32767).toShort()
        }
        return out
    }

    private fun getVibrator(): Vibrator {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            (getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as VibratorManager).defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            getSystemService(Context.VIBRATOR_SERVICE) as Vibrator
        }
    }

    private fun startVibration() {
        try {
            val pattern = longArrayOf(0, 600, 150, 600, 150, 900, 300)
            getVibrator().vibrate(VibrationEffect.createWaveform(pattern, 0))
        } catch (_: Exception) {
        }
    }

    private fun stopVibration() {
        try {
            getVibrator().cancel()
        } catch (_: Exception) {
        }
    }

    private fun createChannels() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val serviceChannel = NotificationChannel(
            CHANNEL_SERVICE,
            "Conexão Smart PDV Alarme",
            NotificationManager.IMPORTANCE_LOW
        )
        val urgencyChannel = NotificationChannel(
            CHANNEL_URGENCY,
            "Alarme de Urgência dos Caixas",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 600, 150, 600, 150, 900)
        }
        nm.createNotificationChannel(serviceChannel)
        nm.createNotificationChannel(urgencyChannel)
    }

    private fun buildServiceNotification(text: String): Notification {
        val pi = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_SERVICE)
            .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
            .setContentTitle("Smart PDV Alarme")
            .setContentText(text)
            .setOngoing(true)
            .setContentIntent(pi)
            .build()
    }

    private fun showUrgencyNotification(pdvSummary: String) {
        val pi = PendingIntent.getActivity(
            this,
            1,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val notif = NotificationCompat.Builder(this, CHANNEL_URGENCY)
            .setSmallIcon(android.R.drawable.ic_dialog_alert)
            .setContentTitle("URGÊNCIA: $pdvSummary")
            .setContentText("Caixa solicitou liberação (F11). Atenda no computador.")
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setOngoing(true)
            .setContentIntent(pi)
            .build()
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(NOTIF_URGENCY_ID, notif)
    }

    private fun updateServiceStatus(text: String, ringing: Boolean) {
        currentStatus = text
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(NOTIF_SERVICE_ID, buildServiceNotification(text))
        broadcastStatus(text, ringing)
    }

    private fun broadcastStatus(text: String, ringing: Boolean) {
        sendBroadcast(
            Intent(ACTION_STATUS)
                .setPackage(packageName)
                .putExtra(EXTRA_STATUS, text)
                .putExtra(EXTRA_RINGING, ringing)
        )
    }
}
