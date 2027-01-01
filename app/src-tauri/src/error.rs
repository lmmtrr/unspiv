use std::collections::BTreeMap;

#[derive(serde::Serialize, Debug)]
pub(crate) struct CommandError {
    pub(crate) code: &'static str,
    message: String,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    params: BTreeMap<&'static str, String>,
}

impl CommandError {
    pub(crate) const UNSUPPORTED_FILE_TYPE: &'static str = "unsupported_file_type";
    pub(crate) const INVALID_PATH: &'static str = "invalid_path";
    pub(crate) const NO_MODELS: &'static str = "no_models";
    pub(crate) const DOWNLOAD_FAILED: &'static str = "download_failed";
    pub(crate) const ACCESS_DENIED: &'static str = "access_denied";
    pub(crate) const CANCELLED: &'static str = "cancelled";
    pub(crate) const LOW_MEMORY: &'static str = "low_memory";
    pub(crate) const LOW_DISK: &'static str = "low_disk";
    pub(crate) const TOO_LARGE: &'static str = "too_large";
    pub(crate) const INTERNAL: &'static str = "internal";

    pub(crate) fn new(code: &'static str, message: impl Into<String>) -> Self {
        let message = message.into();
        if code != Self::CANCELLED && code != Self::NO_MODELS && code != Self::UNSUPPORTED_FILE_TYPE {
            applog!("[error:{}] {}", code, message);
        }
        Self { code, message, params: BTreeMap::new() }
    }

    pub(crate) fn with(mut self, key: &'static str, value: impl Into<String>) -> Self {
        self.params.insert(key, value.into());
        self
    }
}

impl From<String> for CommandError {
    fn from(message: String) -> Self {
        Self::new(Self::INTERNAL, message)
    }
}

impl From<&str> for CommandError {
    fn from(message: &str) -> Self {
        Self::new(Self::INTERNAL, message)
    }
}

impl From<CommandError> for String {
    fn from(error: CommandError) -> Self {
        error.message
    }
}
