use gateway_plugin_sdk::client::{AuthorError, ComposedPlugin, PluginBuilder, methods};

use crate::{PluginState, management};

pub fn plugin(state: PluginState) -> Result<ComposedPlugin, AuthorError> {
    let maintenance_state = state.clone();
    PluginBuilder::from_json(include_bytes!("../../plugin.json"))?
        .management(management::registration(), move |call| {
            let state = state.clone();
            async move { management::handle(state, call).await }
        })?
        .on(methods::RECONCILE, move |call| {
            let state = maintenance_state.clone();
            async move { crate::automation::reconcile(state, call).await }
        })?
        .build()
}
