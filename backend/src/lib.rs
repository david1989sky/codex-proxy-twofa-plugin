mod app;
mod automation;
mod host_calls;
mod management;
mod worker_client;

pub const PLUGIN_ID: &str = "david1989sky.codex-proxy-twofa";

pub fn author_manifest() -> Result<gateway_plugin_sdk::Manifest, gateway_plugin_sdk::ManifestError>
{
    gateway_plugin_sdk::Manifest::from_author_slice(include_bytes!("../../plugin.json"))
}

pub use app::plugin;
pub use management::PluginState;
pub use worker_client::WorkerClient;
