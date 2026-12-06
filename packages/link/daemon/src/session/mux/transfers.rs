//! The requests beside terminals: what this machine serves (`mux.hello`'s `features`), uploads,
//! and the phone's text for the Mac's pasteboard.

use broski_mux::{Upload, UploadRequest};
use broski_mux_proto::{
    ClipboardSetParams, ErrorKind, HelloAnswer, Reply, ReplyError, UploadAnswer, UploadBeginParams,
    UploadParams, FEATURE_CLIPBOARD, FEATURE_HANDOFF, FEATURE_UPLOAD,
};
use serde_json::{Map, Value};

use super::requests::{empty, job, json, parse, reply, Answer, Held, Job};
use super::MuxPump;

impl MuxPump {
    /// `clipboard` only with a pasteboard to write: a machine without one answers
    /// `mux.clipboard_set` `unsupported`.
    pub(super) fn hello(&self) -> HelloAnswer {
        let mut features = vec![FEATURE_UPLOAD.to_owned(), FEATURE_HANDOFF.to_owned()];
        if self.pasteboard.is_some() {
            features.push(FEATURE_CLIPBOARD.to_owned());
        }
        HelloAnswer {
            instance_id: self.instance_id.clone(),
            providers: self.hub.providers(),
            features,
        }
    }

    pub(super) fn upload_begin(&mut self, id: u64, params: Map<String, Value>) -> Option<Reply> {
        let params = match parse::<UploadBeginParams>(params) {
            Ok(params) => params,
            Err(error) => return Some(reply(id, Err(error))),
        };
        if let Some(why) = params.out_of_bounds() {
            return Some(reply(id, Err(ReplyError::new(ErrorKind::Invalid, why))));
        }
        let upload = self.channels.next_number();
        self.uploads.opening(upload, params.size);
        let hub = self.hub.clone();
        let request = UploadRequest {
            name: params.name,
            size: params.size,
        };
        self.spawn(
            id,
            "mux.upload_begin",
            Some(Held::Upload(upload)),
            async move {
                let opened = hub.upload(&params.terminal, request).await?;
                Ok(Answer::Uploading(upload, opened))
            },
        )
    }

    /// The answer to the begin of `upload`, now its provider opened it.
    pub(super) fn opened(
        &mut self,
        upload: u32,
        opened: Box<dyn Upload>,
    ) -> Result<Value, ReplyError> {
        if self.uploads.opened(upload, opened) {
            return Ok(json(&UploadAnswer { upload }));
        }
        Err(ReplyError::new(
            ErrorKind::Conflict,
            "the upload was given up while it opened",
        ))
    }

    pub(super) fn upload_finish(&mut self, id: u64, params: Map<String, Value>) -> Option<Reply> {
        let writer =
            parse::<UploadParams>(params).and_then(|params| self.uploads.finish(params.upload));
        match writer {
            Ok(writer) => self.spawn(id, "mux.upload_finish", None, async move {
                Ok(Answer::Value(json(&writer.landed().await?)))
            }),
            Err(error) => Some(reply(id, Err(error))),
        }
    }

    pub(super) fn clipboard_set(&self, params: Map<String, Value>) -> Result<Job, ReplyError> {
        let Some(pasteboard) = self.pasteboard.clone() else {
            return Err(ReplyError::new(
                ErrorKind::Unsupported,
                "this Mac writes no pasteboard",
            ));
        };
        job(params, move |params: ClipboardSetParams| async move {
            if let Some(why) = params.out_of_bounds() {
                return Err(ReplyError::new(ErrorKind::Invalid, why));
            }
            pasteboard
                .write(params.text)
                .await
                .map_err(|why| ReplyError::new(ErrorKind::ProviderOffline, why))?;
            Ok(empty())
        })
    }
}
