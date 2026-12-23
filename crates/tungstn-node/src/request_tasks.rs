use std::collections::HashMap;
use std::future::Future;

use tokio::task::JoinSet;

/// Owns request tasks so completed work is reaped and shutdown is explicit.
#[derive(Default)]
pub(crate) struct RequestTasks {
    tasks: JoinSet<()>,
    uploads: HashMap<
        String,
        (
            tungstn_core::image_upload::CancellationToken,
            tokio::task::AbortHandle,
        ),
    >,
}

impl RequestTasks {
    pub(crate) fn spawn(&mut self, task: impl Future<Output = ()> + Send + 'static) {
        self.tasks.spawn(task);
    }

    pub(crate) fn reap_finished(&mut self) {
        self.uploads.retain(|_, (_, handle)| !handle.is_finished());
        while let Some(result) = self.tasks.try_join_next() {
            if let Err(error) = result {
                tracing::error!("Request task failed: {error}");
            }
        }
    }

    pub(crate) fn spawn_upload(
        &mut self,
        id: String,
        task: impl Future<Output = ()> + Send + 'static,
    ) {
        let token = tungstn_core::image_upload::CancellationToken::new();
        let handle = self
            .tasks
            .spawn(tungstn_core::image_upload::cancellable_upload(
                token.clone(),
                task,
            ));
        self.uploads.insert(id, (token, handle));
    }

    pub(crate) fn cancel_upload(&mut self, id: &str) {
        if let Some((token, _)) = self.uploads.remove(id) {
            token.cancel();
        }
    }

    pub(crate) async fn shutdown(&mut self) {
        self.tasks.shutdown().await;
    }
}

#[cfg(test)]
mod tests {
    use super::RequestTasks;

    const BATCH_SIZE: usize = 64;

    #[tokio::test]
    async fn completed_tasks_are_reaped_between_input_batches() {
        let mut requests = RequestTasks::default();

        for _ in 0..2 {
            let (finished_sender, mut finished_receiver) = tokio::sync::mpsc::unbounded_channel();
            for _ in 0..BATCH_SIZE {
                let finished_sender = finished_sender.clone();
                requests.spawn(async move {
                    finished_sender.send(()).expect("record completed request");
                });
            }
            drop(finished_sender);
            for _ in 0..BATCH_SIZE {
                finished_receiver.recv().await.expect("request completion");
            }
            requests.reap_finished();
            assert!(requests.tasks.is_empty());
        }
    }

    #[tokio::test]
    async fn cancellation_blocks_preparation_before_it_starts() {
        let mut requests = RequestTasks::default();
        let (start, ready) = tokio::sync::oneshot::channel();
        let (finished, result) = tokio::sync::oneshot::channel();
        requests.spawn_upload("removed".into(), async move {
            ready.await.expect("start request");
            let prepared = tungstn_core::image_upload::prepare_image_upload(
                b"an attachment".to_vec(),
                "text/plain",
            )
            .await;
            finished.send(prepared).expect("record preparation result");
        });
        requests.cancel_upload("removed");
        start.send(()).expect("start cancelled request");
        assert_eq!(
            result
                .await
                .expect("request finished")
                .expect_err("cancelled preparation"),
            tungstn_core::image_upload::PreparationError::Cancelled,
        );
        requests.shutdown().await;
    }

    #[tokio::test]
    async fn preparation_cancellation_keeps_started_network_work_alive() {
        let mut requests = RequestTasks::default();
        let (prepared, ready) = tokio::sync::oneshot::channel();
        let (network_done, network) = tokio::sync::oneshot::channel();
        let (finished, result) = tokio::sync::oneshot::channel();
        requests.spawn_upload("uploading".into(), async move {
            tungstn_core::image_upload::prepare_image_upload(
                b"an attachment".to_vec(),
                "text/plain",
            )
            .await
            .expect("non-image preparation");
            prepared.send(()).expect("preparation complete");
            network.await.expect("network completion");
            finished.send(()).expect("request completion");
        });
        ready.await.expect("network started");
        requests.cancel_upload("unrelated");
        requests.cancel_upload("uploading");
        network_done.send(()).expect("network future remains alive");
        result.await.expect("upload completes normally");
        requests.shutdown().await;
    }
}
