package com.smartpdv.alarme

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.view.Gravity
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat

class MainActivity : AppCompatActivity() {

    private lateinit var urlInput: EditText
    private lateinit var statusView: TextView
    private lateinit var toggleBtn: Button
    private var running = false

    private val statusReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val text = intent.getStringExtra(AlarmService.EXTRA_STATUS) ?: return
            val ringing = intent.getBooleanExtra(AlarmService.EXTRA_RINGING, false)
            statusView.text = text
            statusView.setTextColor(if (ringing) Color.parseColor("#FFEB6B") else Color.parseColor("#B8D0E6"))
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val prefs = getSharedPreferences(AlarmService.PREFS_NAME, MODE_PRIVATE)
        val savedUrl = prefs.getString(AlarmService.KEY_URL, "http://192.168.1.10:3000") ?: "http://192.168.1.10:3000"
        running = prefs.getBoolean(AlarmService.KEY_RUNNING, false)

        val dp = resources.displayMetrics.density
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setBackgroundColor(Color.parseColor("#080D14"))
            setPadding((24 * dp).toInt(), (48 * dp).toInt(), (24 * dp).toInt(), (24 * dp).toInt())
        }

        val subtitle = TextView(this).apply {
            text = "SOMENTE ALARME DE URGÊNCIA · REDE LOCAL"
            textSize = 11f
            setTextColor(Color.parseColor("#8296AF"))
        }

        val title = TextView(this).apply {
            text = "SMART PDV ALARME"
            textSize = 26f
            setTextColor(Color.parseColor("#EFFF37"))
            setPadding(0, (8 * dp).toInt(), 0, (24 * dp).toInt())
        }

        val label = TextView(this).apply {
            text = "Endereço da Central no Wi-Fi da loja:"
            textSize = 14f
            setTextColor(Color.parseColor("#DCEBFF"))
        }

        urlInput = EditText(this).apply {
            setText(savedUrl)
            hint = "http://192.168.1.10:3000"
            inputType = InputType.TYPE_TEXT_VARIATION_URI
            setTextColor(Color.WHITE)
            setHintTextColor(Color.parseColor("#6D8299"))
            setBackgroundColor(Color.parseColor("#111D2E"))
            setPadding((14 * dp).toInt(), (14 * dp).toInt(), (14 * dp).toInt(), (14 * dp).toInt())
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                topMargin = (8 * dp).toInt()
                bottomMargin = (20 * dp).toInt()
            }
        }

        toggleBtn = Button(this).apply {
            textSize = 16f
            setTextColor(Color.parseColor("#F4FF9C"))
            setPadding((16 * dp).toInt(), (18 * dp).toInt(), (16 * dp).toInt(), (18 * dp).toInt())
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = (20 * dp).toInt()
            }
            setOnClickListener { toggleAlarm() }
        }

        statusView = TextView(this).apply {
            text = if (running) "Alarme ativo em segundo plano" else "Toque acima para conectar e ativar"
            textSize = 15f
            gravity = Gravity.CENTER
            setTextColor(Color.parseColor("#B8D0E6"))
        }

        val note = TextView(this).apply {
            text = "Depois de ativar, você pode fechar esta tela e desligar o visor: o alarme continua conectado no Wi-Fi da loja e toca assim que qualquer caixa apertar F11."
            textSize = 12f
            gravity = Gravity.CENTER
            setTextColor(Color.parseColor("#8296AF"))
            setPadding(0, (24 * dp).toInt(), 0, 0)
        }

        root.addView(subtitle)
        root.addView(title)
        root.addView(label)
        root.addView(urlInput)
        root.addView(toggleBtn)
        root.addView(statusView)
        root.addView(note)
        setContentView(root)

        refreshButton()
        requestNotificationPermissionIfNeeded()
        if (running) {
            ContextCompat.startForegroundService(this, Intent(this, AlarmService::class.java))
        }
    }

    override fun onStart() {
        super.onStart()
        val filter = IntentFilter(AlarmService.ACTION_STATUS)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(statusReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            @Suppress("DEPRECATION")
            registerReceiver(statusReceiver, filter)
        }
    }

    override fun onStop() {
        super.onStop()
        try {
            unregisterReceiver(statusReceiver)
        } catch (_: Exception) {
        }
    }

    private fun toggleAlarm() {
        val prefs = getSharedPreferences(AlarmService.PREFS_NAME, MODE_PRIVATE)
        if (!running) {
            val url = urlInput.text.toString().trim().trimEnd('/')
            if (url.isEmpty()) {
                statusView.text = "Informe o endereço da Central (ex: http://192.168.1.10:3000)"
                return
            }
            prefs.edit().putString(AlarmService.KEY_URL, url).putBoolean(AlarmService.KEY_RUNNING, true).apply()
            requestBatteryOptimizationExemption()
            ContextCompat.startForegroundService(this, Intent(this, AlarmService::class.java))
            running = true
        } else {
            stopService(Intent(this, AlarmService::class.java))
            prefs.edit().putBoolean(AlarmService.KEY_RUNNING, false).apply()
            running = false
            statusView.text = "Alarme parado"
        }
        refreshButton()
    }

    private fun refreshButton() {
        if (running) {
            toggleBtn.text = "ALARME ATIVO (TOQUE PARA PARAR)"
            toggleBtn.setBackgroundColor(Color.parseColor("#1D4E6B"))
        } else {
            toggleBtn.text = "CONECTAR E ATIVAR ALARME"
            toggleBtn.setBackgroundColor(Color.parseColor("#2E5C21"))
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 100)
            }
        }
    }

    private fun requestBatteryOptimizationExemption() {
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            if (!pm.isIgnoringBatteryOptimizations(packageName)) {
                startActivity(
                    Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                        data = Uri.parse("package:$packageName")
                    }
                )
            }
        } catch (_: Exception) {
        }
    }
}
