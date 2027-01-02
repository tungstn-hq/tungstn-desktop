//! Compile-time command metadata and routing helpers.

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::error::{CommandError, Result};

/// Legacy command policy: accept and discard any JSON argument value.
pub(crate) type AcceptAnyArgs = serde::de::IgnoredAny;

pub(crate) type DispatchFuture<'a> =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value>> + Send + 'a>>;

pub(crate) fn unknown_command<'a>(command: &str) -> DispatchFuture<'a> {
    let error = CommandError::invalid_arguments(format!("Unknown command: {command}"));
    Box::pin(std::future::ready(Err(error)))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum CommandVisibility {
    Public,
    Private,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct CommandSpec {
    pub id: &'static str,
    pub visibility: CommandVisibility,
}

impl CommandSpec {
    pub(crate) const fn new(id: &'static str, visibility: CommandVisibility) -> Self {
        Self { id, visibility }
    }
}

const EMPTY_COMMAND_SPEC: CommandSpec = CommandSpec::new("", CommandVisibility::Private);

/// A contiguous view over one domain's command metadata.
#[derive(Clone, Copy)]
pub(crate) struct CommandSpecSlice {
    specs: &'static [CommandSpec],
    start: usize,
    end: usize,
}

impl CommandSpecSlice {
    pub(crate) const fn all(specs: &'static [CommandSpec]) -> Self {
        Self::range(specs, 0, specs.len())
    }

    pub(crate) const fn range(specs: &'static [CommandSpec], start: usize, end: usize) -> Self {
        assert!(start <= end);
        assert!(end <= specs.len());
        Self { specs, start, end }
    }
}

/// Count total commands across `slices` at compile time.
pub(crate) const fn count_command_specs(slices: &[CommandSpecSlice]) -> usize {
    let mut count = 0;
    let mut slice_index = 0;

    while slice_index < slices.len() {
        let slice = slices[slice_index];
        count += slice.end - slice.start;
        slice_index += 1;
    }

    count
}

/// Compose fixed command catalogs without runtime allocation or repeated metadata.
pub(crate) const fn collect_command_specs<const N: usize>(
    slices: &[CommandSpecSlice],
) -> [CommandSpec; N] {
    let mut collected = [EMPTY_COMMAND_SPEC; N];
    let mut collected_index = 0;
    let mut slice_index = 0;

    while slice_index < slices.len() {
        let slice = slices[slice_index];
        let mut spec_index = slice.start;
        while spec_index < slice.end {
            assert!(collected_index < N);
            collected[collected_index] = slice.specs[spec_index];
            collected_index += 1;
            spec_index += 1;
        }
        slice_index += 1;
    }

    assert!(collected_index == N);
    collected
}

const fn same_visibility(left: CommandVisibility, right: CommandVisibility) -> bool {
    matches!(
        (left, right),
        (CommandVisibility::Public, CommandVisibility::Public)
            | (CommandVisibility::Private, CommandVisibility::Private)
    )
}

/// Count commands matching `visibility` at compile time.
pub(crate) const fn count_command_ids(
    specs: &[CommandSpec],
    visibility: CommandVisibility,
) -> usize {
    let mut count = 0;
    let mut spec_index = 0;

    while spec_index < specs.len() {
        if same_visibility(specs[spec_index].visibility, visibility) {
            count += 1;
        }
        spec_index += 1;
    }

    count
}

/// Project command IDs of one visibility while preserving catalog order.
pub(crate) const fn collect_command_ids<const N: usize>(
    specs: &[CommandSpec],
    visibility: CommandVisibility,
) -> [&'static str; N] {
    let mut ids = [""; N];
    let mut id_index = 0;
    let mut spec_index = 0;

    while spec_index < specs.len() {
        let spec = specs[spec_index];
        if same_visibility(spec.visibility, visibility) {
            assert!(id_index < N);
            ids[id_index] = spec.id;
            id_index += 1;
        }
        spec_index += 1;
    }

    assert!(id_index == N);
    ids
}

pub(crate) fn decode<T: DeserializeOwned>(args: Value) -> Result<T> {
    serde_json::from_value(args)
        .map_err(|error| CommandError::invalid_arguments(format!("Invalid arguments: {error}")))
}

pub(crate) fn encode<T: Serialize>(response: T) -> Value {
    serde_json::to_value(response).expect("serialization of known type")
}

macro_rules! declare_command_metadata {
    (
        $(
            $name:ident {
                visibility: $visibility:ident,
                id: $id:literal
            }
        ),+ $(,)?
    ) => {
        $(pub(crate) const $name: &str = $id;)+

        pub(crate) const COMMAND_SPECS: &[$crate::command_registry::CommandSpec] = &[
            $(
                $crate::command_registry::CommandSpec::new(
                    $name,
                    $crate::command_registry::CommandVisibility::$visibility,
                ),
            )+
        ];

        pub(crate) fn owns(command: &str) -> bool {
            COMMAND_SPECS.iter().any(|spec| spec.id == command)
        }
    };
}

// Domains may name a focused context; existing declarations retain the AppState compatibility
// boundary until they are migrated deliberately.
macro_rules! declare_sync_commands {
    (
        context: $context_type:ty;
        $(
            $name:ident {
                visibility: $visibility:ident,
                id: $id:literal,
                request: $request_type:ty,
                response: $response_type:ty,
                handler: $handler:path
            }
        ),+ $(,)?
    ) => {
        $crate::command_registry::declare_command_metadata! {
            $(
                $name {
                    visibility: $visibility,
                    id: $id
                },
            )+
        }

        pub(crate) fn dispatch(
            context: &$context_type,
            command: &str,
            args: serde_json::Value,
        ) -> $crate::error::Result<serde_json::Value> {
            match command {
                $(
                    $id => {
                        let request: $request_type = $crate::command_registry::decode(args)?;
                        let response: $crate::error::Result<$response_type> =
                            $handler(context, request);
                        response.map($crate::command_registry::encode)
                    }
                )+
                _ => Err($crate::error::CommandError::invalid_arguments(format!(
                    "Unknown command: {command}"
                ))),
            }
        }
    };
    (
        $(
            $name:ident {
                visibility: $visibility:ident,
                id: $id:literal,
                request: $request_type:ty,
                response: $response_type:ty,
                handler: $handler:path
            }
        ),+ $(,)?
    ) => {
        $crate::command_registry::declare_sync_commands! {
            context: std::sync::Arc<$crate::state::AppState>;
            $(
                $name {
                    visibility: $visibility,
                    id: $id,
                    request: $request_type,
                    response: $response_type,
                    handler: $handler
                },
            )+
        }
    };
}

macro_rules! invoke_registry_handler {
    (Sync, $handler:path, $state:expr, $request:expr) => {
        $handler($state, $request)
    };
    (Async, $handler:path, $state:expr, $request:expr) => {
        $handler($state, $request).await
    };
}

macro_rules! declare_mixed_commands {
    (
        $(
            $name:ident {
                visibility: $visibility:ident,
                id: $id:literal,
                request: $request_type:ty,
                response: $response_type:ty,
                handler: $mode:ident($handler:path)
            }
        ),+ $(,)?
    ) => {
        $crate::command_registry::declare_command_metadata! {
            $(
                $name {
                    visibility: $visibility,
                    id: $id
                },
            )+
        }

        pub(crate) fn dispatch<'a>(
            state: &'a std::sync::Arc<$crate::state::AppState>,
            command: &str,
            args: serde_json::Value,
        ) -> $crate::command_registry::DispatchFuture<'a> {
            match command {
                $(
                    $id => {
                        #[inline(never)]
                        fn invoke<'a>(
                            state: &'a std::sync::Arc<$crate::state::AppState>,
                            args: serde_json::Value,
                        ) -> $crate::command_registry::DispatchFuture<'a> {
                            Box::pin(async move {
                                let request: $request_type =
                                    $crate::command_registry::decode(args)?;
                                let response: $crate::error::Result<$response_type> =
                                    $crate::command_registry::invoke_registry_handler!(
                                        $mode, $handler, state, request
                                    );
                                response.map($crate::command_registry::encode)
                            })
                        }
                        invoke(state, args)
                    }
                )+
                _ => $crate::command_registry::unknown_command(command),
            }
        }
    };
}

macro_rules! declare_async_commands {
    (
        $(
            $name:ident {
                visibility: $visibility:ident,
                id: $id:literal,
                request: $request_type:ty,
                response: $response_type:ty,
                handler: $handler:path
            }
        ),+ $(,)?
    ) => {
        $crate::command_registry::declare_mixed_commands! {
            $(
                $name {
                    visibility: $visibility,
                    id: $id,
                    request: $request_type,
                    response: $response_type,
                    handler: Async($handler)
                },
            )+
        }
    };
}

pub(crate) use {
    declare_async_commands, declare_command_metadata, declare_mixed_commands,
    declare_sync_commands, invoke_registry_handler,
};
