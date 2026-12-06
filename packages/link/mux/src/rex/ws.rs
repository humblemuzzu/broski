//! A WebSocket over Rex's Unix socket, for the control connection and every data connection: the
//! socket checked before each dial, the subprotocol asked for and checked, no Origin header, no
//! compression offered.

use std::path::Path;

use tokio::net::UnixStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::SEC_WEBSOCKET_PROTOCOL;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::WebSocketStream;

pub(super) type Socket = WebSocketStream<UnixStream>;

/// `endpoint` is `/api/control` or `/api/data`; any host name works over a Unix socket.
pub(super) async fn dial(
    path: &Path,
    endpoint: &str,
    subprotocol: &'static str,
    max_message: usize,
) -> Result<Socket, String> {
    let mut request = format!("ws://localhost{endpoint}")
        .into_client_request()
        .map_err(|error| error.to_string())?;
    request.headers_mut().insert(
        SEC_WEBSOCKET_PROTOCOL,
        HeaderValue::from_static(subprotocol),
    );
    crate::socket::check_owned(path).map_err(|error| format!("not dialing: {error}"))?;
    let stream = UnixStream::connect(path)
        .await
        .map_err(|error| format!("cannot reach {}: {error}", path.display()))?;
    let config = WebSocketConfig::default()
        .max_message_size(Some(max_message))
        .max_frame_size(Some(max_message));
    let (socket, _) = tokio_tungstenite::client_async_with_config(request, stream, Some(config))
        .await
        .map_err(|error| format!("the WebSocket upgrade failed: {error}"))?;
    Ok(socket)
}
