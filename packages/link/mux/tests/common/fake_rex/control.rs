//! The fake's control connection: hello and welcome (resuming the client whose token it gets),
//! then one answer per request, each with the `seq` of the last event sent before it.

use std::sync::{Arc, Mutex};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::UnixStream;
use tokio::sync::{mpsc, Notify};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

use super::world::{wait, ControlConn, Ticket, World};

type Answer = Result<Value, (&'static str, String)>;

pub async fn serve(socket: WebSocketStream<UnixStream>, world: Arc<Mutex<World>>) {
    let (mut sink, mut stream) = socket.split();
    let Some(Ok(Message::Text(hello))) = stream.next().await else {
        return;
    };
    let hello: Value = serde_json::from_str(&hello).expect("a hello");
    let (tx, mut rx) = mpsc::unbounded_channel();
    let kill = Arc::new(Notify::new());
    let (conn, welcome) = {
        let mut world = world.lock().expect("world");
        let resumed = hello["reconnect_token"].as_str() == Some(world.token.as_str());
        if resumed {
            world.resumed += 1;
        } else {
            world.client = world.id("client");
        }
        world.token = world.id("token");
        let welcome = json!({"type": "welcome", "protocol": "rex.control.v1",
            "limits": {"max_message_bytes": 1_048_576},
            "client": {"id": world.client, "reconnect_token": world.token, "resumed": resumed}});
        let conn = world.next_conn();
        let control = ControlConn {
            tx: tx.clone(),
            seq: 0,
            kill: Arc::clone(&kill),
        };
        world.controls.insert(conn, control);
        (conn, welcome)
    };
    let _ = sink.send(Message::text(welcome.to_string())).await;
    loop {
        tokio::select! {
            () = kill.notified() => return,
            outgoing = rx.recv() => match outgoing {
                Some(message) => { let _ = sink.send(message).await; }
                None => return,
            },
            incoming = stream.next() => {
                let Some(Ok(Message::Text(text))) = incoming else {
                    world.lock().expect("world").controls.remove(&conn);
                    return;
                };
                let request: Value = serde_json::from_str(&text).expect("a request");
                tokio::spawn(respond(Arc::clone(&world), conn, tx.clone(), request));
            }
        }
    }
}

async fn respond(
    world: Arc<Mutex<World>>,
    conn: u64,
    tx: mpsc::UnboundedSender<Message>,
    request: Value,
) {
    let method = request["method"].as_str().unwrap_or_default().to_owned();
    let payload = request["payload"].clone();
    let (seq, delay) = {
        let mut world = world.lock().expect("world");
        world.calls.push((method.clone(), payload.clone()));
        let seq = world.controls.get(&conn).map_or(0, |conn| conn.seq);
        let delay = (method == "com.superlogical.terminal.write").then(|| {
            world.in_flight += 1;
            world.max_in_flight = world.max_in_flight.max(world.in_flight);
            wait(world.writes.len())
        });
        (seq, delay)
    };
    if let Some(delay) = delay {
        tokio::time::sleep(delay).await;
    }
    let answer = answer(&mut world.lock().expect("world"), &method, &payload);
    let response = match answer {
        Ok(result) => {
            json!({"type": "response", "id": request["id"], "seq": seq, "payload": result})
        }
        Err((code, message)) => json!({"type": "response", "id": request["id"], "seq": seq,
            "error": {"code": code, "message": message, "status": 400}}),
    };
    let _ = tx.send(Message::text(response.to_string()));
}

fn answer(world: &mut World, method: &str, payload: &Value) -> Answer {
    let text = |field: &Value| field.as_str().unwrap_or_default().to_owned();
    let (session, block) = (text(&payload["session_id"]), text(&payload["block_id"]));
    if world.refused.contains(&method) {
        return Err(("internal", format!("{method} failed")));
    }
    if let Some(terminal) = method.strip_prefix("com.superlogical.terminal.") {
        return terminal_method(world, terminal, &block, &payload["args"]);
    }
    match method {
        "session.bootstrap" => Ok(json!({"client_id": world.client,
            "attach_all": {"sessions": sessions(world)}, "selected_session": null})),
        "session.list" => Ok(json!({"sessions": sessions(world)})),
        "block_creator.list" => Ok(json!({"creators": [{"name": "com.superlogical.terminal",
            "api": {"methods": {"write": {}, "resize": {}, "format": {}, "upload_begin": {},
                "program_status": {}, "clipboard_read": {}, "blob_read": {}}}}]})),
        "session.view" => Ok(world.view(&session)),
        "session.attach" | "session.detach" => Ok(json!({})),
        "session.own_block" | "session.disown_block" => {
            let target = text(&payload["block_ids"][0]);
            let owner = (method == "session.own_block").then(|| world.client.clone());
            world.set_owner(&target, owner.clone());
            Ok(json!({"blocks": [{"block_id": target, "owner": owner}]}))
        }
        "block.event" => {
            let pasted = text(&payload["event"]["payload"]["text"]);
            world.writes.push(format!("<paste>{pasted}"));
            Ok(json!({}))
        }
        "data.connect" => Ok(ticket(world, Ticket::Terminal(block))),
        "session.new_window" => Ok(new_window(world, &session)),
        "session.create" => {
            let session = world.id("session");
            world
                .sessions
                .push((session.clone(), text(&payload["label"])));
            let made = new_window(world, &session);
            Ok(json!({"session_id": session, "initial_windows": [made]}))
        }
        "block.close" => close(world, &session, &block, payload["undoable"] == true),
        "client.undo_close" => undo(world),
        _ => Err(("method_not_found", format!("no method {method}"))),
    }
}

fn sessions(world: &World) -> Vec<Value> {
    let listed = world.sessions.iter();
    listed
        .map(|(id, label)| json!({"session_id": id, "label": label}))
        .collect()
}

fn terminal_method(world: &mut World, method: &str, block: &str, args: &Value) -> Answer {
    let Some(found) = world.blocks.get(block) else {
        return Err(("not_found", "block not found".to_owned()));
    };
    match method {
        "title" => Ok(json!({"title": found.title})),
        "pwd" => Ok(json!({"pwd": "file://studio.local/Users/me/My%20Code"})),
        "process" => Ok(
            json!({"last_exit": null, "foreground": {"pid": 42, "name": "claude",
            "user_id": 501, "cwd": "/Users/me/My Code"}}),
        ),
        "size" => Ok(
            json!({"columns": found.cols, "rows": found.rows, "cell_width_px": 8,
            "cell_height_px": 16, "owner": found.owner, "desired": []}),
        ),
        "program_status" => Ok(json!({"records": found.status})),
        "format" if args["format"] == "vt" => Ok(json!({"content": format!("<paint of {block}>")})),
        "format" => Ok(json!({"content": found.screen})),
        "clipboard_read" | "blob_read" => copy_page(world, args),
        "write" => {
            let data = args["data"].as_str().unwrap_or_default().to_owned();
            world.in_flight -= 1;
            world.writes.push(data.clone());
            world.output(block, data.as_bytes());
            Ok(json!({"bytes_written": data.len()}))
        }
        "resize" => {
            let found = world.blocks.get_mut(block).expect("found");
            let size = |field: &str| u16::try_from(args[field].as_u64().unwrap_or(1)).unwrap_or(1);
            (found.cols, found.rows) = (size("columns"), size("rows"));
            world.resize_record(block);
            Ok(json!({}))
        }
        "upload_begin" => {
            let name = args["name"].as_str().unwrap_or_default().to_owned();
            let size = args["size"].as_u64().unwrap_or_default();
            let block = block.to_owned();
            Ok(ticket(world, Ticket::Upload { block, name, size }))
        }
        _ => Err(("method_not_found", format!("no block method {method}"))),
    }
}

/// A page of a stored copy, `max_bytes` from `offset`, as Rex pages it.
fn copy_page(world: &World, args: &Value) -> Answer {
    let id = args["id"].as_u64().unwrap_or_default();
    let Some(text) = world.copies.get(&id) else {
        return Err(("not_found", "no such copy".to_owned()));
    };
    let offset = usize::try_from(args["offset"].as_u64().unwrap_or(0)).unwrap_or(usize::MAX);
    let max = usize::try_from(args["max_bytes"].as_u64().unwrap_or(49_152)).unwrap_or(49_152);
    let page: String = text
        .get(offset..)
        .unwrap_or_default()
        .chars()
        .take(max / 4)
        .collect();
    let eof = offset + page.len() >= text.len();
    Ok(json!({"id": id, "data": page, "total": text.len(), "eof": eof}))
}

fn ticket(world: &mut World, ticket: Ticket) -> Value {
    let bytes = world.random16();
    world.tickets.insert(bytes.to_vec(), ticket);
    json!({"ticket": URL_SAFE_NO_PAD.encode(bytes), "expires_in_ms": 60_000})
}

fn new_window(world: &mut World, session: &str) -> Value {
    let (window, block) = world.add_window(session);
    json!({"window_id": window, "block_ids": [block], "revision": world.revision})
}

fn close(world: &mut World, session: &str, block: &str, undoable: bool) -> Answer {
    let found = world
        .blocks
        .get_mut(block)
        .ok_or(("not_found", "no block".to_owned()))?;
    found.window = None;
    world.end_stream(block, Some(4000));
    if undoable {
        world.held.push(block.to_owned());
    } else {
        world.blocks.remove(block);
        world.session_event(session, "block_closed", json!({"block_id": block}));
    }
    world.view_changed(session);
    Ok(json!({"block_id": block, "revision": world.revision}))
}

fn undo(world: &mut World) -> Answer {
    let block = world
        .held
        .pop()
        .ok_or(("not_found", "nothing to undo".to_owned()))?;
    let client = world.client.clone();
    let found = world.blocks.get_mut(&block).expect("held");
    found.window = Some("window:w1".to_owned());
    found.owner = Some(client);
    let session = found.session.clone();
    world.view_changed(&session);
    Ok(json!({"session_id": session, "window_id": "window:w1", "block_id": block}))
}
