package ai.oodle.rum

import org.json.JSONArray
import org.json.JSONObject

/**
 * Reads the record of a native crash that Android 12 and later give: a
 * protocol buffer (tombstone.proto of the Android sources). The SDK reads
 * the few fields that it sends, and skips the others (registers, memory),
 * so it needs no library and no generated code. A record that was cut
 * gives what was read before the cut.
 */
internal class Tombstone private constructor() {
  private class Frame(
    var relPc: Long = 0,
    var function: String = "",
    var offset: Long = 0,
    var file: String = "",
    var buildId: String = "",
  )

  private class Thread(var id: Long = 0, var name: String = "", val frames: ArrayList<Frame> = ArrayList())

  private var crashedId = 0L
  private var codeName = ""
  private var hasAddress = false
  private var address = 0L
  private var abortMessage = ""
  private val threads = ArrayList<Thread>()

  private fun stackOf(t: Thread): String =
    t.frames
      .mapIndexed { i, f ->
        val symbol = if (f.function.isEmpty()) "" else " (${f.function}+${f.offset})"
        val build = if (f.buildId.isEmpty()) "" else " (BuildId: ${f.buildId})"
        "#%02d pc %016x  %s".format(java.util.Locale.ROOT, i, f.relPc, f.file) + symbol + build
      }.joinToString("\n")

  private val crashed: Thread?
    get() = threads.firstOrNull { it.id == crashedId }

  val stack: String
    get() = crashed?.let { stackOf(it) } ?: ""

  val message: String
    get() = abortMessage

  fun threadsJson(): JSONArray {
    val out = JSONArray()
    threads
      .sortedBy { if (it.id == crashedId) 0 else 1 }
      .take(ThreadStacks.MAX_THREADS)
      .forEach { out.put(ThreadStacks.thread(it.name, it.id == crashedId, null, stackOf(it))) }
    return out
  }

  /** Adds the signal code (SEGV_MAPERR) and the address of the fault. */
  fun putMeta(meta: JSONObject) {
    if (codeName.isNotEmpty()) meta.put("code", codeName)
    if (hasAddress) meta.put("address", "0x" + java.lang.Long.toHexString(address))
  }

  /** The fields of one message: a varint gives [number], bytes give [bytes]. */
  private class Reader(private val data: ByteArray, private var at: Int, private val end: Int) {
    var field = 0
    var number = 0L
    private var from = 0
    private var to = 0

    fun next(): Boolean {
      if (at >= end) return false
      val tag = varint()
      field = (tag ushr 3).toInt()
      number = 0
      from = 0
      to = 0
      when ((tag and 7).toInt()) {
        0 -> number = varint()
        1 -> skip(8)
        2 -> {
          val size = varint()
          require(size >= 0 && size <= end - at) { "cut" }
          from = at
          to = at + size.toInt()
          at = to
        }
        5 -> skip(4)
        else -> throw IllegalArgumentException("wire type")
      }
      return true
    }

    private fun skip(n: Int) {
      require(n <= end - at) { "cut" }
      at += n
    }

    private fun varint(): Long {
      var value = 0L
      var shift = 0
      while (shift < 64) {
        require(at < end) { "cut" }
        val b = data[at++].toInt()
        value = value or ((b and 0x7f).toLong() shl shift)
        if (b and 0x80 == 0) return value
        shift += 7
      }
      throw IllegalArgumentException("varint")
    }

    fun text(): String = String(data, from, to - from, Charsets.UTF_8)

    fun message() = Reader(data, from, to)
  }

  private fun read(r: Reader) {
    while (r.next()) {
      when (r.field) {
        6 -> crashedId = r.number
        10 -> readSignal(r.message())
        14 -> abortMessage = r.text()
        16 -> readThreadEntry(r.message())
      }
    }
  }

  private fun readSignal(r: Reader) {
    while (r.next()) {
      when (r.field) {
        4 -> codeName = r.text()
        8 -> hasAddress = r.number != 0L
        9 -> address = r.number
      }
    }
  }

  /** An entry of the map from a thread id to its thread. */
  private fun readThreadEntry(r: Reader) {
    while (r.next()) if (r.field == 2) threads.add(readThread(r.message()))
  }

  private fun readThread(r: Reader): Thread {
    val t = Thread()
    while (r.next()) {
      when (r.field) {
        1 -> t.id = r.number
        2 -> t.name = r.text()
        4 -> if (t.frames.size < ThreadStacks.MAX_FRAMES) t.frames.add(readFrame(r.message()))
      }
    }
    return t
  }

  private fun readFrame(r: Reader): Frame {
    val f = Frame()
    while (r.next()) {
      when (r.field) {
        1 -> f.relPc = r.number
        4 -> f.function = r.text()
        5 -> f.offset = r.number
        6 -> f.file = r.text()
        8 -> f.buildId = r.text()
      }
    }
    return f
  }

  companion object {
    fun parse(data: ByteArray, size: Int = data.size): Tombstone {
      val t = Tombstone()
      safely { t.read(Reader(data, 0, size)) }
      return t
    }
  }
}
