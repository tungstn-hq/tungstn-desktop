use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
};

use super::{TimelineGenerationRegistry, TimelineKey};

fn room(name: &str) -> TimelineKey {
    TimelineKey::new("client", format!("!{name}:example.org"))
}

fn install(
    registry: &Arc<TimelineGenerationRegistry<&'static str>>,
    key: &TimelineKey,
    value: &'static str,
) -> (super::TimelineActiveToken, Vec<&'static str>) {
    registry
        .reserve(key.clone())
        .claim()
        .expect("candidate is current")
        .install(value)
        .expect("candidate installs")
}

#[test]
fn sequential_reopen_replaces_and_returns_the_previous_session() {
    let registry = Arc::new(TimelineGenerationRegistry::new());
    let key = room("sequential");
    let (first_token, previous) = install(&registry, &key, "first");
    assert!(previous.is_empty());
    assert_eq!(registry.with_active(&key, |_, value| *value), Some("first"));

    let (second_token, previous) = install(&registry, &key, "second");
    assert_eq!(previous, ["first"]);
    assert!(second_token.generation() > first_token.generation());
    assert!(registry.remove_active(&first_token).is_empty());
    assert_eq!(registry.remove_active(&second_token), ["second"]);
    assert_eq!(registry.active_generation(&key), None);
}

#[test]
fn generations_and_close_barriers_increase_globally_across_rooms() {
    let registry = Arc::new(TimelineGenerationRegistry::<()>::default());
    let first = registry.reserve(room("first"));
    let first_generation = first.generation();
    drop(first);
    let close = registry.close(&room("second"));
    let third = registry.reserve(room("first"));

    assert_eq!(first_generation.value(), 1);
    assert_eq!(close.barrier.value(), 2);
    assert_eq!(third.generation().value(), 3);
}

#[test]
fn abandoned_pending_and_claimed_candidates_cancel_themselves() {
    let registry = Arc::new(TimelineGenerationRegistry::new());
    let key = room("abandoned");
    let older = registry.reserve(key.clone());
    let older_generation = older.generation();
    {
        let newer = registry.reserve(key.clone());
        assert!(newer.generation() > older_generation);
    }

    let claim = older.claim().expect("older is current after newer drops");
    drop(claim);
    assert_eq!(registry.active_generation(&key), None);
    assert!(
        registry
            .reserve(key)
            .claim()
            .expect("fresh candidate claims")
            .install("fresh")
            .is_ok()
    );
}

#[test]
fn older_candidate_finishing_first_cannot_resurrect() {
    let registry = Arc::new(TimelineGenerationRegistry::new());
    let key = room("older-first");
    let older = registry.reserve(key.clone());
    let newer = registry.reserve(key.clone());

    assert!(older.claim().is_none());
    assert_eq!(
        newer
            .claim()
            .expect("newer candidate wins")
            .install("newer")
            .expect("newer installs")
            .1,
        Vec::<&str>::new()
    );
    assert_eq!(registry.with_active(&key, |_, value| *value), Some("newer"));
}

#[test]
fn newer_reservation_invalidates_an_older_claim_at_install_time() {
    let registry = Arc::new(TimelineGenerationRegistry::new());
    let key = room("claim-race");
    let older_claim = registry
        .reserve(key.clone())
        .claim()
        .expect("older initially claims");
    let newer = registry.reserve(key);

    assert_eq!(older_claim.install("older"), Err("older"));
    assert_eq!(
        newer
            .claim()
            .expect("newer now claims")
            .install("newer")
            .expect("newer installs")
            .1,
        Vec::<&str>::new()
    );
}

#[test]
fn close_during_prepare_invalidates_active_and_pending_generations() {
    let registry = Arc::new(TimelineGenerationRegistry::new());
    let key = room("close-prepare");
    let (active_token, _) = install(&registry, &key, "active");
    let preparing = registry.reserve(key.clone());
    let preparing_generation = preparing.generation();

    let close = registry.close(&key);
    assert_eq!(close.active, Some("active"));
    assert!(close.barrier > preparing_generation);
    assert!(preparing.claim().is_none());
    assert!(registry.remove_active(&active_token).is_empty());
}

#[test]
fn close_during_claim_returns_the_uninstalled_candidate() {
    let registry = Arc::new(TimelineGenerationRegistry::new());
    let key = room("close-claim");
    let claim = registry
        .reserve(key.clone())
        .claim()
        .expect("candidate claims");

    let close = registry.close(&key);
    assert_eq!(close.active, None);
    assert_eq!(claim.install("candidate"), Err("candidate"));

    let reopened = registry.reserve(key);
    assert!(reopened.generation() > close.barrier);
}

#[test]
fn close_is_room_scoped() {
    let registry = Arc::new(TimelineGenerationRegistry::new());
    let closed_key = room("closed");
    let other_key = room("other");
    let closed = registry.reserve(closed_key.clone());
    let other = registry.reserve(other_key);

    registry.close(&closed_key);
    assert!(closed.claim().is_none());
    assert!(
        other
            .claim()
            .expect("other room remains current")
            .install("other")
            .is_ok()
    );
}

#[test]
fn stale_token_cleanup_cannot_remove_or_mutate_the_replacement() {
    let registry = Arc::new(TimelineGenerationRegistry::new());
    let key = room("stale-cleanup");
    let (first_token, _) = install(&registry, &key, "first");
    let (second_token, previous) = install(&registry, &key, "second");
    assert_eq!(previous, ["first"]);

    assert!(registry.remove_active(&first_token).is_empty());
    assert_eq!(registry.with_active_mut(&first_token, |_| "stale"), None);
    assert_eq!(
        registry.with_active_mut(&second_token, |value| {
            *value = "current";
            *value
        }),
        Some("current")
    );
}

#[test]
fn activity_handoff_suppresses_stale_output() {
    let registry = Arc::new(TimelineGenerationRegistry::new());
    let key = room("activity");
    let first = registry.reserve(key.clone());
    let first_activity = first.activity();
    let first_claim = first.claim().expect("first claims");
    let (first_token, _) = first_claim.install("first").expect("first installs");
    assert!(first_activity.is_active());

    let second = registry.reserve(key);
    let second_activity = second.activity();
    let second_claim = second.claim().expect("second claims");
    let (second_token, previous) = second_claim.install("second").expect("second installs");

    assert_eq!(previous, ["first"]);
    assert!(!first_activity.is_active());
    assert!(second_activity.is_active());
    assert_eq!(first_activity.run_if_active(|| "stale"), None);
    assert_eq!(second_activity.run_if_active(|| "current"), Some("current"));

    assert!(registry.remove_active(&first_token).is_empty());
    assert_eq!(registry.remove_active(&second_token), ["second"]);
    assert!(!second_activity.is_active());
}

#[test]
fn activity_handoff_waits_for_accepted_output_before_replacement_activation() {
    let registry = Arc::new(TimelineGenerationRegistry::new());
    let key = room("activity-in-flight");
    let first = registry.reserve(key.clone());
    let first_activity = first.activity();
    first
        .claim()
        .expect("first claims")
        .install("first")
        .expect("first installs");

    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let output_finished = Arc::new(AtomicBool::new(false));
    let first_output_finished = output_finished.clone();
    let active_output = {
        let first_activity = first_activity.clone();
        thread::spawn(move || {
            assert_eq!(
                first_activity.run_if_active(|| {
                    entered_tx.send(()).expect("signal accepted output");
                    release_rx.recv().expect("release accepted output");
                    first_output_finished.store(true, Ordering::SeqCst);
                    "finished"
                }),
                Some("finished")
            );
        })
    };
    entered_rx.recv().expect("output holds the activity guard");

    let second = registry.reserve(key);
    let second_activity = second.activity();
    let second_claim = second.claim().expect("second claims");
    let (deactivation_started_tx, deactivation_started_rx) = mpsc::channel();
    first_activity.notify_when_deactivation_starts(deactivation_started_tx);
    let (replacement_done_tx, replacement_done_rx) = mpsc::channel();
    let replacement_output_finished = output_finished;
    let replacement = thread::spawn(move || {
        let installed = second_claim.install("second");
        assert!(
            replacement_output_finished.load(Ordering::SeqCst),
            "replacement activated before accepted output finished"
        );
        replacement_done_tx
            .send(installed)
            .expect("report replacement result");
    });

    deactivation_started_rx
        .recv()
        .expect("replacement reached activity deactivation");
    assert_eq!(
        replacement_done_rx.try_recv(),
        Err(mpsc::TryRecvError::Empty),
        "replacement must wait while accepted output holds the read guard"
    );

    release_tx.send(()).expect("release accepted output");
    active_output.join().expect("accepted output thread joins");
    let (_, previous) = replacement_done_rx
        .recv()
        .expect("replacement reports")
        .expect("replacement installs");
    assert_eq!(previous, ["first"]);
    replacement.join().expect("replacement thread joins");
    assert!(!first_activity.is_active());
    assert!(second_activity.is_active());
}

#[test]
fn parent_handoff_retires_an_installed_child_and_rejects_a_prepared_child_in_both_orders() {
    let registry = Arc::new(TimelineGenerationRegistry::new());
    let room = room("parent-handoff");
    let thread = |id: &str| {
        TimelineKey::scoped(
            &room.client_id,
            &room.room_id,
            tungstn_ipc_types::TimelineScope::Thread {
                root_event_id: id.into(),
            },
        )
    };
    let a = thread("$a");
    let b = thread("$b");
    let (old, _) = install(&registry, &room, "room g1");
    let g1 = old.generation().value();
    let next = registry
        .reserve(room.clone())
        .claim()
        .expect("prepare replacement room");
    let installed = registry
        .reserve_thread(a.clone(), g1)
        .expect("reserve A under g1");
    let emitting = installed.activity();
    let (old_a, _) = installed
        .claim()
        .expect("claim A")
        .install("A")
        .expect("install A");
    let pending = registry
        .reserve_thread(b.clone(), g1)
        .expect("reserve B under g1")
        .claim()
        .expect("claim B");

    let (current, retired) = next.install("room g2").expect("replace room");
    assert_eq!(retired, ["room g1", "A"]);
    assert!(emitting.run_if_active(|| ()).is_none());
    assert!(registry.active_generation(&a).is_none());
    assert_eq!(pending.install("delayed B"), Err("delayed B"));
    assert!(registry.reserve_thread(b.clone(), g1).is_none());

    let next_a = registry
        .reserve_thread(a, current.generation().value())
        .expect("A under g2");
    let live = next_a.activity();
    next_a
        .claim()
        .expect("claim new A")
        .install("new A")
        .expect("install new A");
    assert!(registry.remove_active(&old).is_empty());
    assert!(registry.remove_active(&old_a).is_empty());
    assert!(live.is_active());
    let pending = registry
        .reserve_thread(b, current.generation().value())
        .expect("reserve B before exact close");
    assert_eq!(registry.remove_active(&current), ["room g2", "new A"]);
    assert!(!live.is_active());
    assert!(pending.claim().is_none());
}
