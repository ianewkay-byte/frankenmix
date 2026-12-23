package com.yg.frankenmix

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import java.io.OutputStream

class MainActivity : Activity() {
    private lateinit var web: WebView
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private val FILE_CHOOSER = 1001

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = 0xFF0b0d12.toInt()
        window.navigationBarColor = 0xFF0b0d12.toInt()
        web = WebView(this)
        web.setBackgroundColor(0xFF0b0d12.toInt())
        setContentView(web, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        WebView.setWebContentsDebuggingEnabled(true)
        val ws: WebSettings = web.settings
        ws.javaScriptEnabled = true
        ws.domStorageEnabled = true
        ws.databaseEnabled = true
        ws.allowFileAccess = true
        ws.allowContentAccess = true
        ws.mediaPlaybackRequiresUserGesture = false
        ws.setSupportZoom(false)
        ws.builtInZoomControls = false
        ws.displayZoomControls = false
        ws.textZoom = 100
        ws.setAllowFileAccessFromFileURLs(true)
        ws.setAllowUniversalAccessFromFileURLs(true)
        ws.cacheMode = WebSettings.LOAD_DEFAULT
        web.addJavascriptInterface(Bridge(), "AndroidBridge")
        web.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                view?.evaluateJavascript(
                    "(function(){var s=document.createElement('style');" +
                        "s.textContent='*{-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}'+" +
                        "'input,textarea{-webkit-user-select:text;user-select:text}'+" +
                        "'html,body{overscroll-behavior:none}';" +
                        "document.head&&document.head.appendChild(s);})()", null
                )
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(wv: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                filePathCallback?.onReceiveValue(null)
                filePathCallback = callback
                val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "audio/*"
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                }
                startActivityForResult(Intent.createChooser(intent, "选择音频"), FILE_CHOOSER)
                return true
            }
        }
        web.loadUrl("file:///android_asset/web/index.html")
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == FILE_CHOOSER) {
            var results: Array<Uri>? = null
            if (resultCode == RESULT_OK && data != null) {
                val cd = data.clipData
                results = if (cd != null) Array(cd.itemCount) { cd.getItemAt(it).uri } else data.data?.let { arrayOf(it) }
            }
            filePathCallback?.onReceiveValue(results)
            filePathCallback = null
            return
        }
        super.onActivityResult(requestCode, resultCode, data)
    }

    inner class Bridge {
        private var out: OutputStream? = null
        private var fileName = ""

        @JavascriptInterface
        fun begin(name: String) {
            try { out?.close() } catch (e: Exception) { }
            fileName = name
            val type = if (name.endsWith(".mp3")) "audio/mpeg" else "audio/wav"
            val cv = ContentValues()
            cv.put(MediaStore.MediaColumns.DISPLAY_NAME, name)
            cv.put(MediaStore.MediaColumns.MIME_TYPE, type)
            cv.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_MUSIC + "/FrankenMix")
            val uri = contentResolver.insert(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, cv)
            out = uri?.let { contentResolver.openOutputStream(it) }
        }

        @JavascriptInterface
        fun chunk(b64: String) {
            try { out?.write(Base64.decode(b64, Base64.DEFAULT)) } catch (e: Exception) { }
        }

        @JavascriptInterface
        fun end() {
            try { out?.close() } catch (e: Exception) { }
            out = null
            runOnUiThread {
                Toast.makeText(this@MainActivity, "已保存到 音乐/FrankenMix/" + fileName, Toast.LENGTH_LONG).show()
            }
        }
    }
}
