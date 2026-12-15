mod agx_bridge;
mod agx_mcp;

use agx_bridge::{
    cancel_chat_stream, ensure_gateway_running, get_agx_status, get_gateway_status,
    send_chat_stream, stop_gateway, AppState,
};
use agx_mcp::{mcp_cancel_task, mcp_reply_approval, mcp_run_task};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState::new())
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_gateway_status,
            ensure_gateway_running,
            stop_gateway,
            get_agx_status,
            send_chat_stream,
            cancel_chat_stream,
            mcp_run_task,
            mcp_reply_approval,
            mcp_cancel_task,
        ])
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
