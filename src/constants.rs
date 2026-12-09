//! Shared defaults, client versions and user agents.
//!
//! Keeping these in one place avoids the client/version drift that used to
//! exist between the player, playlist, search and download code paths.

pub const DEFAULT_TIMEOUT_SECS: u64 = 30;
pub const DEFAULT_PLAYLIST_LIMIT: u64 = 500;
pub const DEFAULT_PLAYLIST_ITEMS: &str = "1-";
pub const DEFAULT_FORMAT: &str = "bestvideo+bestaudio/best";
pub const DEFAULT_AUDIO_FORMAT: &str = "bestaudio/best";
pub const DEFAULT_OUTPUT: &str = "{title} [{id}].{ext}";
pub const DEFAULT_SUB_LANGS: &str = "all";
pub const DEFAULT_SUB_FORMAT: &str = "vtt";
pub const DEFAULT_RETRIES: u32 = 5;

pub const WEB_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";
pub const VISIONOS_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
pub const TV_SAMSUNG_UA: &str = "Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/2.4.0 TV Safari/538.1";
pub const TV_DOWNGRADED_UA: &str = "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version";
pub const IOS_PRODUCER_UA: &str =
    "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)";

pub const WEB_CLIENT_VERSION: &str = "2.20260708.00.00";
pub const VISIONOS_CLIENT_VERSION: &str = "1.02";
pub const TV_SAMSUNG_CLIENT_VERSION: &str = "5.20260707";
pub const IOS_PRODUCER_CLIENT_VERSION: &str = "0.147.945";

pub const VISIONOS_CLIENT_ID: &str = "101";
pub const TV_SAMSUNG_CLIENT_ID: &str = "7";
pub const WEB_CLIENT_ID: &str = "1";
pub const IOS_PRODUCER_CLIENT_ID: &str = "92";
