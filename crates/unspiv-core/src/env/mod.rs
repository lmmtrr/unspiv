#![allow(non_snake_case)]
#![allow(non_upper_case_globals)]
pub mod clip_binding;
pub mod clip_cache;
pub mod clip_fit;
pub mod clip_store;
pub mod environment;
pub mod glb;
pub mod pose;
mod humanoid;
pub mod prefabs;
pub mod references;
mod rects;
mod shaderlab;
pub mod sources;
mod sprites;
pub mod state_machine;
pub mod timeline;

pub use clip_binding::ClipBindings;
pub use environment::{Environment, texture_rgba, unity_value_to_json, unity_value_to_json_blobs};

#[cfg(test)]
mod tests {
    fn assert_send_sync<T: Send + Sync>() {}

    #[test]
    fn environment_is_send_sync() {
        assert_send_sync::<super::Environment>();
    }
}
