package tools.lars.wgo.sdk

/** Event types the WGO backend accepts (`t` on the wire). */
public object WgoEventType {
    public const val PAGEVIEW: String = "pageview"
    public const val CLICK: String = "click"
    public const val ERROR: String = "error"
    public const val HTTP_ERROR: String = "http_error"
    public const val CUSTOM: String = "custom"
    public const val IDENTIFY: String = "identify"
}

/**
 * One event, as sent to `POST <endpoint>/ingest` (the same wire format as the web SDK). `beforeSend` receives these
 * and may change any field.
 */
public class WgoEvent(
    /** UUID v4; the backend drops duplicates by id, so a retried batch is stored once. */
    public var id: String,
    /** One of [WgoEventType]. */
    public var type: String,
    /** When it happened, ms since the epoch. */
    public var ts: Long,
    /** Session id. */
    public var session: String,
    /** User id, once identified. */
    public var user: String? = null,
    /** `app:/<screen>` for apps. */
    public var url: String,
    /** The screen name, e.g. `/settings`. */
    public var path: String,
    public var title: String? = null,
    /** The previous screen's url (pageviews only). */
    public var ref: String? = null,
    /** Per-type payload (`d` on the wire). */
    public var data: MutableMap<String, Any?>? = null,
) {
    public fun toJson(): Map<String, Any?> = LinkedHashMap<String, Any?>().apply {
        put("id", id)
        put("t", type)
        put("ts", ts)
        put("s", session)
        user?.let { put("u", it) }
        put("url", url)
        put("path", path)
        title?.let { put("title", it) }
        ref?.let { put("ref", it) }
        data?.let { put("d", it) }
    }

    override fun toString(): String = Json.encode(toJson())

    public companion object {
        /** An event read back from the persisted queue, or null when it isn't one. */
        public fun fromJson(j: Any?): WgoEvent? {
            if (j !is Map<*, *>) return null
            val id = j["id"] as? String ?: return null
            val t = j["t"] as? String ?: return null
            val ts = j["ts"] as? Number ?: return null
            val s = j["s"] as? String ?: return null
            val url = j["url"] as? String ?: return null
            val path = j["path"] as? String ?: return null
            val d = j["d"] as? Map<*, *>
            return WgoEvent(
                id = id,
                type = t,
                ts = ts.toLong(),
                session = s,
                user = j["u"] as? String,
                url = url,
                path = path,
                title = j["title"] as? String,
                ref = j["ref"] as? String,
                data = d?.entries?.associateTo(LinkedHashMap()) { (k, v) -> k.toString() to v },
            )
        }
    }
}
