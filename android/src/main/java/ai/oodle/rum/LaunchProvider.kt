package ai.oodle.rum

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri

/**
 * Holds no data. Android creates the providers of an app before
 * Application.onCreate, and this one installs the LaunchTracker. It runs at
 * each start of the process, so it does nothing else.
 */
internal class LaunchProvider : ContentProvider() {
  override fun onCreate(): Boolean {
    safely { context?.let { LaunchTracker.install(it) } }
    return true
  }

  override fun query(
    uri: Uri,
    projection: Array<out String>?,
    selection: String?,
    selectionArgs: Array<out String>?,
    sortOrder: String?,
  ): Cursor? = null

  override fun getType(uri: Uri): String? = null

  override fun insert(uri: Uri, values: ContentValues?): Uri? = null

  override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0

  override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = 0
}
