package com.hoppe.tender

import android.Manifest
import android.app.Activity
import android.app.NotificationManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.graphics.Color
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import java.io.File

// The UI: the bridge's own web pages in a WebView, at http://127.0.0.1:<port>/
// (LoopbackServer, piped to the core in the service's worker). It starts the
// engine if it isn't running, waits for the server, sets the token cookie and
// loads. Everything on screen is the core's HTML — this class only frames it.
class MainActivity : Activity() {
    private val main = Handler(Looper.getMainLooper())
    private lateinit var root: FrameLayout
    private lateinit var web: WebView
    private var waitedMs = 0
    private var origin: String? = null
    private var pendingDownload: File? = null
    private var pendingChooser: ValueCallback<Array<Uri>>? = null
    private var pendingCamera: PermissionRequest? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        root = edgeToEdgeRoot()
        web = newWebView()
        root.addView(web)
        setContentView(root)
        drawUnderSystemBars()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFICATIONS_PERMISSION)
        }
        if (!HostService.isRunning) {
            Prefs.setAutostart(this, true)
            startForegroundService(Intent(this, HostService::class.java))
        }
        loadWhenReady()
    }

    override fun onResume() {
        super.onResume()
        HostService.loopback?.onDownload = ::offerDownload
        restoreEngineNotification()
    }

    // The engine can run on with its notification gone. A first launch starts
    // the service while the permission prompt above is still open, and
    // Android 13+ drops a notification posted without the permission — the
    // Allow that follows doesn't bring it back. Android 14+ also lets the
    // user swipe it away. Closing the prompt resumes this activity, as does
    // any return to the app: here the service posts it again, through
    // startForeground so it stays the service's own notification.
    private fun restoreEngineNotification() {
        if (!HostService.isRunning) return
        val nm = getSystemService(NotificationManager::class.java)
        if (!nm.areNotificationsEnabled()) return
        if (nm.getNotificationChannel(HostService.CHANNEL_ID)?.importance == NotificationManager.IMPORTANCE_NONE) return
        if (nm.activeNotifications.any { it.id == HostService.NOTIFICATION_ID }) return
        startForegroundService(Intent(this, HostService::class.java))
    }

    // A WebView goes on calling its page visible after the activity has left
    // the screen, so the QR scanner, which stops when its page is hidden, kept
    // the camera on. These tell the page. They touch this view only: the
    // engine's WebView belongs to the service and runs on. Not onPause, which
    // also fires under the camera permission dialog.
    override fun onStart() {
        super.onStart()
        web.onResume()
    }

    override fun onStop() {
        web.onPause()
        super.onStop()
    }

    override fun onPause() {
        HostService.loopback?.let { if (it.onDownload == ::offerDownload) it.onDownload = null }
        super.onPause()
    }

    // Every WebView in the app shares one renderer process with the service's
    // hidden one, so when it dies this view dies too — and an unhandled
    // onRenderProcessGone kills the whole app process, engine included.
    // targetSdk 35+ draws every window edge to edge on Android 15+, and the
    // theme's action bar then lay over the top of the page: the tab row sat
    // hidden behind it. Now there is no action bar (manifest theme), and the
    // page lives in a container padded by the system bars, the cutout and
    // the keyboard (which also keeps a focused field above it); the WebView
    // itself ignores padding, so it isn't the one padded. On Android 11–14
    // the window is made edge to edge too, so this padding is the only one
    // on every version. Dark bar icons on the page's white.
    private fun edgeToEdgeRoot(): FrameLayout = FrameLayout(this).apply {
        setBackgroundColor(Color.WHITE)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            setOnApplyWindowInsetsListener { v, insets ->
                val bars = insets.getInsets(
                    WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime(),
                )
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
                WindowInsets.CONSUMED
            }
        }
    }

    // After setContentView: the insets controller needs the decor view.
    private fun drawUnderSystemBars() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
        window.setDecorFitsSystemWindows(false)
        val light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or
            WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
        window.insetsController?.setSystemBarsAppearance(light, light)
    }

    private fun newWebView(): WebView = WebView(this).apply {
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        webViewClient = object : WebViewClient() {
            // Our pages stay here; anything else (an explorer link, a
            // lightning: or nostr+walletconnect: URI) goes to the app that
            // handles it.
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                val ours = origin?.let { url.toString().startsWith("$it/") || url.toString() == it } ?: false
                if (ours) return false
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE))
                } catch (_: ActivityNotFoundException) {
                    Toast.makeText(this@MainActivity, "No app can open ${url.scheme}: links", Toast.LENGTH_SHORT).show()
                }
                return true
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                HostLog.append(this@MainActivity, "ui: renderer gone (crash=${detail.didCrash()}) — new view")
                if (view === web) {
                    pendingCamera = null
                    root.removeView(web)
                    web.destroy()
                    web = newWebView()
                    root.addView(web)
                    waitedMs = 0
                    main.postDelayed({ loadWhenReady() }, 500)
                }
                return true
            }
        }
        webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                HostLog.append(this@MainActivity, "ui ${m.messageLevel()} ${m.message()}")
                return true
            }

            // getUserMedia from the Send tab's QR scanner. Only our own page
            // gets the camera, and only the camera; Android's permission for
            // the app is asked for on the first scan.
            override fun onPermissionRequest(request: PermissionRequest) {
                val ours = origin != null && request.origin.toString().trimEnd('/') == origin
                val camera = request.resources.contentEquals(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE))
                if (!ours || !camera) return request.deny()
                if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    return request.grant(request.resources)
                }
                pendingCamera?.deny()
                pendingCamera = request
                requestPermissions(arrayOf(Manifest.permission.CAMERA), CAMERA_PERMISSION)
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest) {
                if (pendingCamera === request) pendingCamera = null
            }

            // <input type="file"> (the /setup restore): the system picker.
            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams,
            ): Boolean {
                pendingChooser?.onReceiveValue(null)
                pendingChooser = callback
                return try {
                    startActivityForResult(params.createIntent(), CHOOSE_REQUEST)
                    true
                } catch (_: ActivityNotFoundException) {
                    pendingChooser = null
                    Toast.makeText(this@MainActivity, "No app to pick files with", Toast.LENGTH_LONG).show()
                    false
                }
            }
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != CAMERA_PERMISSION) return
        val request = pendingCamera ?: return
        pendingCamera = null
        // Denied (or the dialog dismissed): the page hears NotAllowedError and says so.
        if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) request.grant(request.resources) else request.deny()
    }

    private fun loadWhenReady() {
        val server = HostService.loopback
        val token = HostService.token
        if (server == null || token == null) {
            waitedMs += 100
            if (waitedMs > 15_000) {
                HostLog.append(this, "ui: the engine's server didn't come up in 15 s")
                web.loadData("<p style='font-family:sans-serif'>The wallet engine didn't start. Close the app and open it again.</p>", "text/html", "utf-8")
                return
            }
            main.postDelayed({ loadWhenReady() }, 100)
            return
        }
        val o = "http://127.0.0.1:${server.port}"
        origin = o
        server.onDownload = ::offerDownload
        CookieManager.getInstance().setCookie(o, "${LoopbackServer.COOKIE}=$token; HttpOnly; SameSite=Strict; Path=/")
        CookieManager.getInstance().flush()
        web.loadUrl("$o/")
    }

    // Called on a loopback thread when the core sent a download (/backup):
    // ask where to keep it, copy it there, and delete our copy either way.
    private fun offerDownload(file: File, name: String, mime: String) {
        main.post {
            pendingDownload?.delete()
            pendingDownload = file
            val pick = Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(mime)
                .putExtra(Intent.EXTRA_TITLE, name)
            try {
                startActivityForResult(pick, SAVE_REQUEST)
            } catch (_: ActivityNotFoundException) {
                file.delete()
                pendingDownload = null
                Toast.makeText(this, "No app to save files with", Toast.LENGTH_LONG).show()
            }
        }
    }

    @Deprecated("Activity.onActivityResult")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == CHOOSE_REQUEST) {
            pendingChooser?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data))
            pendingChooser = null
            return
        }
        if (requestCode != SAVE_REQUEST) return super.onActivityResult(requestCode, resultCode, data)
        val file = pendingDownload ?: return
        pendingDownload = null
        val uri: Uri? = data?.data
        try {
            if (resultCode == RESULT_OK && uri != null) {
                contentResolver.openOutputStream(uri, "wt")?.use { out -> file.inputStream().use { it.copyTo(out) } }
                HostLog.append(this, "download saved (${file.length()} bytes)")
                Toast.makeText(this, "Saved", Toast.LENGTH_SHORT).show()
            }
        } catch (e: Exception) {
            HostLog.append(this, "download save failed: ${e.message}")
            Toast.makeText(this, "Saving failed: ${e.message}", Toast.LENGTH_LONG).show()
        } finally {
            file.delete()
        }
    }

    @Deprecated("Activity.onBackPressed")
    override fun onBackPressed() {
        if (web.canGoBack()) web.goBack() else super.onBackPressed()
    }

    override fun onDestroy() {
        web.destroy()
        super.onDestroy()
    }

    companion object {
        private const val SAVE_REQUEST = 1
        private const val CHOOSE_REQUEST = 2
        private const val NOTIFICATIONS_PERMISSION = 1
        private const val CAMERA_PERMISSION = 2
    }
}
