//! Input validation helpers for all Tauri IPC commands.
//!
//! Every command that receives data from the frontend must validate its inputs
//! through this module before proceeding. This is the backend's primary defense
//! against malformed, oversized, or malicious payloads.
//!
//! Constants are defined in [`crate::generated_validation`] (auto-generated from
//! `packages/contracts/src/validation-limits.ts`) and re-exported here for
//! backward compatibility.

use crate::payloads::{ApiResponse, BackendError};

// Re-export all generated constants so existing code continues to work
// without changing import paths.
pub use crate::generated_validation::*;

// ====================== REGEX PATTERNS ======================

/// Pattern for valid model names: alphanumeric, dash, underscore, colon, dot,
/// and forward slash (for namespaced models like `UncensoredAi/diddy`).
/// Must also be within [`MAX_MODEL_NAME_LEN`].
pub fn is_valid_model_name(name: &str) -> bool {
    if name.is_empty() || name.len() > MAX_MODEL_NAME_LEN {
        return false;
    }
    name.chars()
        .all(|c| c.is_alphanumeric() || c == '-' || c == '_' || c == ':' || c == '.' || c == '/')
}

/// Pattern for valid request IDs: alphanumeric with dash and underscore.
pub fn is_valid_request_id(id: &str) -> bool {
    if id.is_empty() || id.len() > MAX_REQUEST_ID_LEN {
        return false;
    }
    id.chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Checks whether a role string is one of the allowed values.
pub fn is_valid_role(role: &str) -> bool {
    !role.is_empty() && role.len() <= MAX_ROLE_LEN && VALID_ROLES.contains(&role)
}

/// Checks whether a language code is one of the allowed values.
pub fn is_valid_language(lang: &str) -> bool {
    VALID_LANGUAGES.contains(&lang)
}

// ====================== VALIDATION HELPERS ======================

/// Builds a validation error `ApiResponse`.
pub fn validation_error<T>(code: &'static str, message: impl Into<String>) -> ApiResponse<T> {
    ApiResponse {
        success: false,
        data: None,
        error: Some(BackendError::new(code, message)),
    }
}

// ====================== SHARED SAMPLING-PARAM RANGE CHECKS ======================
//
// Single-field range validators shared by every entry point that receives
// sampling parameters: the chat-options payload ([`validate_chat_options`])
// and the persisted settings struct
// ([`crate::conversation::validation`]). Keeping the checks in one place
// guarantees both surfaces reject identical values with identical messages.

/// Validates a temperature value against [`TEMPERATURE_RANGE`].
pub fn validate_temperature(value: f64) -> Result<(), String> {
    // RangeInclusive::contains rejects NaN, so a non-finite value cannot
    // slip through both comparisons being false.
    if !(TEMPERATURE_RANGE.0 as f64..=TEMPERATURE_RANGE.1 as f64).contains(&value) {
        return Err(format!(
            "temperature must be between {} and {}, got {}",
            TEMPERATURE_RANGE.0, TEMPERATURE_RANGE.1, value
        ));
    }
    Ok(())
}

/// Validates a top_k value against [`TOP_K_RANGE`].
pub fn validate_top_k(value: i64) -> Result<(), String> {
    if value < TOP_K_RANGE.0 as i64 || value > TOP_K_RANGE.1 as i64 {
        return Err(format!(
            "top_k must be between {} and {}, got {}",
            TOP_K_RANGE.0, TOP_K_RANGE.1, value
        ));
    }
    Ok(())
}

/// Validates a top_p value against [`TOP_P_RANGE`].
pub fn validate_top_p(value: f64) -> Result<(), String> {
    if !(TOP_P_RANGE.0 as f64..=TOP_P_RANGE.1 as f64).contains(&value) {
        return Err(format!(
            "top_p must be between {} and {}, got {}",
            TOP_P_RANGE.0, TOP_P_RANGE.1, value
        ));
    }
    Ok(())
}

/// Validates a num_predict value against [`NUM_PREDICT_RANGE`].
pub fn validate_num_predict(value: i32) -> Result<(), String> {
    if value < NUM_PREDICT_RANGE.0 || value > NUM_PREDICT_RANGE.1 {
        return Err(format!(
            "num_predict must be between {} and {}, got {}",
            NUM_PREDICT_RANGE.0, NUM_PREDICT_RANGE.1, value
        ));
    }
    Ok(())
}

/// Validates a num_ctx value against [`NUM_CTX_RANGE`]. Accepts `i64` so
/// both the signed settings field and the unsigned option field fit.
pub fn validate_num_ctx(value: i64) -> Result<(), String> {
    if value < NUM_CTX_RANGE.0 as i64 || value > NUM_CTX_RANGE.1 as i64 {
        return Err(format!(
            "num_ctx must be between {} and {}, got {}",
            NUM_CTX_RANGE.0, NUM_CTX_RANGE.1, value
        ));
    }
    Ok(())
}

/// Validates a stop-sequence list against [`MAX_STOP_SEQUENCES`] and
/// [`MAX_STOP_SEQUENCE_LEN`].
pub fn validate_stop_sequences(stops: &[String]) -> Result<(), String> {
    if stops.len() > MAX_STOP_SEQUENCES {
        return Err(format!(
            "stop sequences must not exceed {}, got {}",
            MAX_STOP_SEQUENCES,
            stops.len()
        ));
    }
    for s in stops {
        if s.len() > MAX_STOP_SEQUENCE_LEN {
            return Err(format!(
                "each stop sequence must be at most {} bytes, got {}",
                MAX_STOP_SEQUENCE_LEN,
                s.len()
            ));
        }
    }
    Ok(())
}

/// Validates all fields of [`ChatOptions`](crate::payloads::ChatOptions).
/// Returns `Ok(())` if all present fields are within range, or a descriptive error.
pub fn validate_chat_options(opts: &crate::payloads::ChatOptions) -> Result<(), String> {
    if let Some(t) = opts.temperature {
        validate_temperature(t as f64)?;
    }
    if let Some(k) = opts.top_k {
        validate_top_k(k as i64)?;
    }
    if let Some(p) = opts.top_p {
        validate_top_p(p as f64)?;
    }
    if let Some(n) = opts.num_predict {
        validate_num_predict(n)?;
    }
    if let Some(n) = opts.num_ctx {
        validate_num_ctx(n as i64)?;
    }
    if let Some(ref stops) = opts.stop {
        validate_stop_sequences(stops)?;
    }
    Ok(())
}

/// Validates a single [`ChatMessage`](crate::payloads::ChatMessage).
pub fn validate_chat_message(msg: &crate::payloads::ChatMessage) -> Result<(), String> {
    if !is_valid_role(&msg.role) {
        return Err(format!(
            "invalid role {:?}; expected one of {:?}",
            msg.role, VALID_ROLES
        ));
    }
    if msg.content.len() > MAX_MESSAGE_CONTENT_LEN {
        return Err(format!(
            "message content exceeds {} bytes (got {})",
            MAX_MESSAGE_CONTENT_LEN,
            msg.content.len()
        ));
    }
    if let Some(ref images) = msg.images {
        if images.len() > MAX_IMAGES_PER_MESSAGE {
            return Err(format!(
                "message has {} images, maximum is {}",
                images.len(),
                MAX_IMAGES_PER_MESSAGE
            ));
        }
        for (i, img) in images.iter().enumerate() {
            if img.len() > MAX_IMAGE_B64_LEN {
                return Err(format!(
                    "image {} exceeds {} bytes (got {})",
                    i,
                    MAX_IMAGE_B64_LEN,
                    img.len()
                ));
            }
        }
    }
    Ok(())
}

// ====================== STORE FILENAME VALIDATION ======================

/// Validates a store filename for the key-value persistence layer.
///
/// Rejects path separators, `..`, control characters, empty names, and
/// overlong names so a webview cannot point the store plugin at files
/// outside the app's data directory (e.g. `../../.ssh/authorized_keys`).
pub fn validate_store_filename(file: &str) -> Result<(), String> {
    if file.is_empty() {
        return Err("store filename must not be empty".to_string());
    }
    if file.len() > MAX_STORE_FILENAME_LEN {
        return Err(format!(
            "store filename exceeds {} bytes (got {})",
            MAX_STORE_FILENAME_LEN,
            file.len()
        ));
    }
    if file.contains("..") {
        return Err("store filename must not contain '..'".to_string());
    }
    if file.contains('/') || file.contains('\\') {
        return Err("store filename must not contain path separators".to_string());
    }
    if file.chars().any(char::is_control) {
        return Err("store filename must not contain control characters".to_string());
    }
    Ok(())
}

/// Validates a store key used by the key-value layer.
pub fn validate_store_key(key: &str) -> Result<(), String> {
    if key.is_empty() {
        return Err("store key must not be empty".to_string());
    }
    if key.len() > MAX_STORE_KEY_LEN {
        return Err(format!(
            "store key exceeds {} bytes (got {})",
            MAX_STORE_KEY_LEN,
            key.len()
        ));
    }
    if key.chars().any(char::is_control) {
        return Err("store key must not contain control characters".to_string());
    }
    Ok(())
}

/// Enforces the serialized-size cap on a store value (defense against a
/// buggy/compromised frontend writing arbitrarily large blobs to disk).
pub fn validate_store_value(value: &serde_json::Value) -> Result<(), String> {
    let len = match serde_json::to_vec(value) {
        Ok(bytes) => bytes.len(),
        Err(e) => return Err(format!("store value is not serializable: {}", e)),
    };
    if len > MAX_STORE_VALUE_LEN {
        return Err(format!(
            "store value exceeds {} bytes (got {})",
            MAX_STORE_VALUE_LEN, len
        ));
    }
    Ok(())
}

// ====================== TESTS ======================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error_codes;
    use crate::payloads::ChatOptions;

    // --- is_valid_model_name ---

    #[test]
    fn valid_model_names() {
        assert!(is_valid_model_name("llama3"));
        assert!(is_valid_model_name("llama3:latest"));
        assert!(is_valid_model_name("my-model_v2.1"));
        assert!(is_valid_model_name("a"));
        assert!(is_valid_model_name("UncensoredAi/diddy"));
        assert!(is_valid_model_name("UncensoredAi/diddy:latest"));
    }

    #[test]
    fn invalid_model_names() {
        assert!(!is_valid_model_name(""));
        assert!(!is_valid_model_name("model with spaces"));
        assert!(!is_valid_model_name("model;injection"));
        assert!(!is_valid_model_name("model\nnewline"));
        assert!(!is_valid_model_name(&"x".repeat(MAX_MODEL_NAME_LEN + 1)));
    }

    // --- is_valid_request_id ---

    #[test]
    fn valid_request_ids() {
        assert!(is_valid_request_id("abc123"));
        assert!(is_valid_request_id("req-123_abc"));
        assert!(is_valid_request_id("a"));
    }

    #[test]
    fn invalid_request_ids() {
        assert!(!is_valid_request_id(""));
        assert!(!is_valid_request_id("id with spaces"));
        assert!(!is_valid_request_id("id/special!"));
        assert!(!is_valid_request_id(&"x".repeat(MAX_REQUEST_ID_LEN + 1)));
    }

    // --- is_valid_role ---

    #[test]
    fn valid_roles() {
        assert!(is_valid_role("system"));
        assert!(is_valid_role("user"));
        assert!(is_valid_role("assistant"));
    }

    #[test]
    fn invalid_roles() {
        assert!(!is_valid_role(""));
        assert!(!is_valid_role("admin"));
        assert!(!is_valid_role(&"x".repeat(MAX_ROLE_LEN + 1)));
    }

    // --- is_valid_language ---

    #[test]
    fn valid_languages() {
        assert!(is_valid_language("en"));
        assert!(is_valid_language("ar"));
    }

    #[test]
    fn invalid_languages() {
        assert!(!is_valid_language("fr"));
        assert!(!is_valid_language(""));
        assert!(!is_valid_language("EN"));
    }

    // --- shared sampling-param range helpers ---

    #[test]
    fn sampling_range_helpers_accept_boundaries() {
        assert!(validate_temperature(TEMPERATURE_RANGE.0 as f64).is_ok());
        assert!(validate_temperature(TEMPERATURE_RANGE.1 as f64).is_ok());
        assert!(validate_top_k(TOP_K_RANGE.0 as i64).is_ok());
        assert!(validate_top_k(TOP_K_RANGE.1 as i64).is_ok());
        assert!(validate_top_p(TOP_P_RANGE.0 as f64).is_ok());
        assert!(validate_top_p(TOP_P_RANGE.1 as f64).is_ok());
        assert!(validate_num_predict(NUM_PREDICT_RANGE.0).is_ok());
        assert!(validate_num_predict(NUM_PREDICT_RANGE.1).is_ok());
        assert!(validate_num_ctx(NUM_CTX_RANGE.0 as i64).is_ok());
        assert!(validate_num_ctx(NUM_CTX_RANGE.1 as i64).is_ok());
        assert!(validate_stop_sequences(&[]).is_ok());
        assert!(validate_stop_sequences(&["x".repeat(MAX_STOP_SEQUENCE_LEN)]).is_ok());
    }

    #[test]
    fn sampling_range_helpers_reject_out_of_range_and_non_finite() {
        assert!(validate_temperature(TEMPERATURE_RANGE.1 as f64 + 0.1).is_err());
        assert!(validate_temperature(f64::NAN).is_err());
        assert!(validate_top_k((TOP_K_RANGE.0 as i64) - 1).is_err());
        assert!(validate_top_k((TOP_K_RANGE.1 as i64) + 1).is_err());
        assert!(validate_top_p(TOP_P_RANGE.1 as f64 + 0.1).is_err());
        assert!(validate_top_p(f64::NAN).is_err());
        assert!(validate_num_predict(NUM_PREDICT_RANGE.0 - 1).is_err());
        assert!(validate_num_predict(NUM_PREDICT_RANGE.1 + 1).is_err());
        // A negative num_ctx from the signed settings field is rejected.
        assert!(validate_num_ctx(-1).is_err());
        assert!(validate_num_ctx(NUM_CTX_RANGE.1 as i64 + 1).is_err());
        assert!(validate_stop_sequences(&["x".repeat(MAX_STOP_SEQUENCE_LEN + 1)]).is_err());
    }

    // --- validate_chat_options ---

    #[test]
    fn valid_chat_options_defaults() {
        let opts = ChatOptions::default();
        assert!(validate_chat_options(&opts).is_ok());
    }

    #[test]
    fn valid_chat_options_typical() {
        let opts = ChatOptions {
            temperature: Some(0.7),
            top_k: Some(40),
            top_p: Some(0.9),
            num_predict: Some(2048),
            num_ctx: Some(4096),
            stop: Some(vec!["\n".to_string()]),
        };
        assert!(validate_chat_options(&opts).is_ok());
    }

    #[test]
    fn invalid_temperature_too_high() {
        let opts = ChatOptions {
            temperature: Some(3.0),
            ..Default::default()
        };
        let err = validate_chat_options(&opts).unwrap_err();
        assert!(err.contains("temperature"));
    }

    #[test]
    fn invalid_temperature_negative() {
        let opts = ChatOptions {
            temperature: Some(-0.1),
            ..Default::default()
        };
        let err = validate_chat_options(&opts).unwrap_err();
        assert!(err.contains("temperature"));
    }

    #[test]
    fn invalid_top_k_zero() {
        let opts = ChatOptions {
            top_k: Some(0),
            ..Default::default()
        };
        let err = validate_chat_options(&opts).unwrap_err();
        assert!(err.contains("top_k"));
    }

    #[test]
    fn invalid_top_p_over_one() {
        let opts = ChatOptions {
            top_p: Some(1.5),
            ..Default::default()
        };
        let err = validate_chat_options(&opts).unwrap_err();
        assert!(err.contains("top_p"));
    }

    #[test]
    fn invalid_num_predict_too_high() {
        let opts = ChatOptions {
            num_predict: Some(99999),
            ..Default::default()
        };
        let err = validate_chat_options(&opts).unwrap_err();
        assert!(err.contains("num_predict"));
    }

    #[test]
    fn valid_num_predict_negative_one() {
        let opts = ChatOptions {
            num_predict: Some(-1),
            ..Default::default()
        };
        assert!(validate_chat_options(&opts).is_ok());
    }

    #[test]
    fn too_many_stop_sequences() {
        let opts = ChatOptions {
            stop: Some(
                (0..=MAX_STOP_SEQUENCES)
                    .map(|i| format!("stop{}", i))
                    .collect(),
            ),
            ..Default::default()
        };
        let err = validate_chat_options(&opts).unwrap_err();
        assert!(err.contains("stop sequences"));
    }

    #[test]
    fn stop_sequence_too_long() {
        let opts = ChatOptions {
            stop: Some(vec!["x".repeat(MAX_STOP_SEQUENCE_LEN + 1)]),
            ..Default::default()
        };
        let err = validate_chat_options(&opts).unwrap_err();
        assert!(err.contains("stop sequence"));
    }

    // --- validate_chat_message ---

    #[test]
    fn valid_chat_message() {
        let msg = crate::payloads::ChatMessage {
            role: "user".to_string(),
            content: "Hello".to_string(),
            images: None,
        };
        assert!(validate_chat_message(&msg).is_ok());
    }

    #[test]
    fn invalid_chat_message_bad_role() {
        let msg = crate::payloads::ChatMessage {
            role: "hacker".to_string(),
            content: "Hello".to_string(),
            images: None,
        };
        let err = validate_chat_message(&msg).unwrap_err();
        assert!(err.contains("invalid role"));
    }

    #[test]
    fn invalid_chat_message_content_too_long() {
        let msg = crate::payloads::ChatMessage {
            role: "user".to_string(),
            content: "x".repeat(MAX_MESSAGE_CONTENT_LEN + 1),
            images: None,
        };
        let err = validate_chat_message(&msg).unwrap_err();
        assert!(err.contains("message content exceeds"));
    }

    #[test]
    fn invalid_chat_message_too_many_images() {
        let msg = crate::payloads::ChatMessage {
            role: "user".to_string(),
            content: "see this".to_string(),
            images: Some(vec!["data".to_string(); MAX_IMAGES_PER_MESSAGE + 1]),
        };
        let err = validate_chat_message(&msg).unwrap_err();
        assert!(err.contains("images"));
    }

    #[test]
    fn invalid_chat_message_image_too_large() {
        let msg = crate::payloads::ChatMessage {
            role: "user".to_string(),
            content: "see this".to_string(),
            images: Some(vec!["x".repeat(MAX_IMAGE_B64_LEN + 1)]),
        };
        let err = validate_chat_message(&msg).unwrap_err();
        assert!(err.contains("image 0 exceeds"));
    }

    // --- validation_error helper ---

    #[test]
    fn validation_error_response() {
        let resp: ApiResponse<String> = validation_error(error_codes::INVALID_INPUT, "bad data");
        assert!(!resp.success);
        assert!(resp.data.is_none());
        assert_eq!(resp.error.unwrap().code, "INVALID_INPUT");
    }

    // --- generated constants match expected values ---

    #[test]
    fn generated_constants_sanity() {
        assert_eq!(MAX_MODEL_NAME_LEN, 128);
        assert_eq!(MAX_REQUEST_ID_LEN, 128);
        assert_eq!(MAX_MESSAGE_CONTENT_LEN, 64 * 1024);
        assert_eq!(MAX_MESSAGES_COUNT, 1000);
        assert_eq!(MAX_IMAGES_PER_MESSAGE, 10);
        assert_eq!(MAX_IMAGE_B64_LEN, 10 * 1024 * 1024);
        assert_eq!(MAX_LOG_ENTRY_LEN, 10 * 1024);
        assert_eq!(MAX_LOG_CLEAR_TOKEN_LEN, 64);
        assert_eq!(MAX_TITLE_INPUT_LEN, 10 * 1024);
        assert_eq!(MAX_ROLE_LEN, 32);
        assert_eq!(TEMPERATURE_RANGE, (0.0, 2.0));
        assert_eq!(TOP_K_RANGE, (1, 200));
        assert_eq!(TOP_P_RANGE, (0.0, 1.0));
        assert_eq!(NUM_PREDICT_RANGE, (-1, 32768));
        assert_eq!(NUM_CTX_RANGE, (1, 2_097_152));
        assert_eq!(MAX_STOP_SEQUENCES, 10);
        assert_eq!(MAX_STOP_SEQUENCE_LEN, 256);
        assert_eq!(VALID_ROLES, &["system", "user", "assistant"]);
        assert_eq!(VALID_LANGUAGES, &["en", "ar"]);
        assert_eq!(MAX_STORE_FILENAME_LEN, 256);
        assert_eq!(MAX_STORE_KEY_LEN, 256);
        assert_eq!(MAX_STORE_VALUE_LEN, 1024 * 1024);
    }

    // --- store validation ---

    #[test]
    fn store_filename_rejects_path_traversal() {
        assert!(validate_store_filename("../evil.json").is_err());
        assert!(validate_store_filename("../../.ssh/config").is_err());
        assert!(validate_store_filename("/abs/path.json").is_err());
        assert!(validate_store_filename("a\\b.json").is_err());
    }

    #[test]
    fn store_filename_rejects_control_and_empty_and_long() {
        assert!(validate_store_filename("").is_err());
        assert!(validate_store_filename("bad\u{1}.json").is_err());
        assert!(validate_store_filename(&"x".repeat(MAX_STORE_FILENAME_LEN + 1)).is_err());
    }

    #[test]
    fn store_filename_accepts_plain_names() {
        assert!(validate_store_filename("settings.json").is_ok());
        assert!(validate_store_filename("logs.backup.json").is_ok());
    }

    #[test]
    fn store_key_rejects_empty_control_long() {
        assert!(validate_store_key("").is_err());
        assert!(validate_store_key("bad\u{7}key").is_err());
        assert!(validate_store_key(&"k".repeat(MAX_STORE_KEY_LEN + 1)).is_err());
        assert!(validate_store_key("preferences.theme").is_ok());
    }

    #[test]
    fn store_value_over_limit_rejected() {
        let big = serde_json::json!({ "blob": "x".repeat(MAX_STORE_VALUE_LEN) });
        assert!(validate_store_value(&big).is_err());
        let small = serde_json::json!({ "a": 1 });
        assert!(validate_store_value(&small).is_ok());
    }
}
