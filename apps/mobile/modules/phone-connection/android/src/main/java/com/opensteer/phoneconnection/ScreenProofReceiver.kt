package com.opensteer.phoneconnection

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.opensteer.phoneconnection.core.ScreenProofs

/**
 * Screen setup on a computer asks, with `am broadcast` over ADB, which Opensteer runner this
 * phone's app is, so the screen joins this phone rather than becoming a second one. The manifest
 * lets only a sender holding DUMP (the ADB shell) reach it. It answers at once, from the stored
 * enrollment, and shows nothing.
 */
class ScreenProofReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ScreenProofs.ACTION) return
        val answer = try {
            PhoneConnectionRuntime.get(context.applicationContext)
                .screenProof(intent.getStringExtra("deploymentId"), intent.getStringExtra("nonce"))
        } catch (_: Exception) { ScreenProofs.refused("not-enrolled") }
        setResultCode(if (answer.signed) Activity.RESULT_OK else Activity.RESULT_CANCELED)
        setResultData(answer.data.toString())
    }
}
