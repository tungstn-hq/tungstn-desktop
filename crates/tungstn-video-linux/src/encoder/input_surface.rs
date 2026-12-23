use std::{
    borrow::Borrow,
    sync::{
        Arc,
        mpsc::{Receiver, SyncSender, TryRecvError, TrySendError, sync_channel},
    },
};

use libva::{Display, Surface, UsageHint, VA_RT_FORMAT_YUV420};

/// A VA surface which returns to a thread-safe pool once the encoder releases it.
///
/// cros-codecs' built-in `PooledVaSurface` deliberately uses `Rc<RefCell<_>>`, which keeps
/// capture and encoding on one thread. This handle preserves the same ownership rule while making
/// the release path a bounded channel, so conversion and encoding can live on separate threads.
pub struct VaapiInputSurface {
    surface: Option<Surface<()>>,
    recycler: SyncSender<Surface<()>>,
}

impl VaapiInputSurface {
    fn new(surface: Surface<()>, recycler: SyncSender<Surface<()>>) -> Self {
        Self {
            surface: Some(surface),
            recycler,
        }
    }
}

impl Borrow<Surface<()>> for VaapiInputSurface {
    fn borrow(&self) -> &Surface<()> {
        self.surface
            .as_ref()
            .expect("VA input surface remains present until its handle is dropped")
    }
}

impl Drop for VaapiInputSurface {
    fn drop(&mut self) {
        let Some(surface) = self.surface.take() else {
            return;
        };
        match self.recycler.try_send(surface) {
            Ok(()) | Err(TrySendError::Disconnected(_)) => {}
            Err(TrySendError::Full(surface)) => {
                tracing::error!(
                    surface_id = surface.id(),
                    "VA input surface recycler overflowed; discarded an encoder surface"
                );
            }
        }
    }
}

/// Capture-thread side of the bounded recyclable VA input-surface ring.
pub(crate) struct VaapiInputSurfacePool {
    display: Arc<Display>,
    available: Receiver<Surface<()>>,
    recycler: SyncSender<Surface<()>>,
    surface_count: usize,
}

impl VaapiInputSurfacePool {
    pub(crate) fn allocate(
        display: &Arc<Display>,
        width: u32,
        height: u32,
        surface_count: usize,
    ) -> Result<Self, libva::VaError> {
        let surfaces = display.create_surfaces(
            VA_RT_FORMAT_YUV420,
            None,
            width,
            height,
            Some(
                UsageHint::USAGE_HINT_ENCODER
                    | UsageHint::USAGE_HINT_EXPORT
                    | UsageHint::USAGE_HINT_VPP_WRITE,
            ),
            vec![(); surface_count],
        )?;
        let (recycler, available) = sync_channel(surface_count);
        for surface in surfaces {
            recycler
                .try_send(surface)
                .expect("new VA input-surface channel has exact allocation capacity");
        }
        Ok(Self {
            display: Arc::clone(display),
            available,
            recycler,
            surface_count,
        })
    }

    pub(crate) fn acquire(&self) -> Option<VaapiInputSurface> {
        match self.available.try_recv() {
            Ok(surface) => Some(VaapiInputSurface::new(surface, self.recycler.clone())),
            Err(TryRecvError::Empty | TryRecvError::Disconnected) => None,
        }
    }

    pub(crate) const fn surface_count(&self) -> usize {
        self.surface_count
    }

    pub(crate) fn display(&self) -> &Arc<Display> {
        &self.display
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_send<T: Send>() {}

    #[test]
    fn recyclable_surface_boundary_is_send() {
        assert_send::<VaapiInputSurface>();
        assert_send::<VaapiInputSurfacePool>();
    }
}
