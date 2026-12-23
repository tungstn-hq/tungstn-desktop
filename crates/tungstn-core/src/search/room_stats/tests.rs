use std::collections::BTreeSet;

use matrix_sdk::{
    ruma::{
        events::{
            AnyGlobalAccountDataEvent,
            room::join_rules::{JoinRule, Restricted},
        },
        room_id,
        serde::Raw,
        user_id,
    },
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_base::DmRoomDefinition;
use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
use serde_json::json;

use super::*;

#[tokio::test]
async fn classifies_sdk_metadata_without_homeserver_requests() {
    use SearchIndexRoomKind::{Direct, Invite, Knock, KnockRestricted, Private, Public, Unknown};

    let server = MatrixMockServer::new().await;
    // The protocol's m.direct marking takes precedence over a client preference
    // that limits DMs to two members.
    let client = server
        .client_builder()
        .on_builder(|builder| builder.dm_room_definition(DmRoomDefinition::TwoMembers))
        .build()
        .await;
    let events = EventFactory::new().sender(client.user_id().expect("own user"));
    let bot = user_id!("@bot:example.org");
    let cases = [
        (
            room_id!("!dm:example.org"),
            2,
            Some(JoinRule::Invite),
            false,
            Direct,
        ),
        (
            room_id!("!group-dm:example.org"),
            3,
            Some(JoinRule::Invite),
            false,
            Direct,
        ),
        (
            room_id!("!two-person-room:example.org"),
            2,
            Some(JoinRule::Invite),
            false,
            Invite,
        ),
        (
            room_id!("!public:example.org"),
            2,
            Some(JoinRule::Public),
            false,
            Public,
        ),
        (
            room_id!("!public-dm:example.org"),
            2,
            Some(JoinRule::Public),
            false,
            Direct,
        ),
        (
            room_id!("!restricted:example.org"),
            10,
            Some(JoinRule::Restricted(Restricted::new(vec![]))),
            false,
            SearchIndexRoomKind::Restricted,
        ),
        (
            room_id!("!knock:example.org"),
            10,
            Some(JoinRule::Knock),
            false,
            Knock,
        ),
        (
            room_id!("!knock-restricted:example.org"),
            10,
            Some(JoinRule::KnockRestricted(Restricted::new(vec![]))),
            false,
            KnockRestricted,
        ),
        (
            room_id!("!reserved-private:example.org"),
            10,
            Some(JoinRule::Private),
            false,
            Private,
        ),
        (room_id!("!unknown:example.org"), 10, None, false, Unknown),
        (
            room_id!("!bot-dm:example.org"),
            3,
            Some(JoinRule::Invite),
            true,
            Direct,
        ),
    ];
    let direct_data = serde_json::from_value::<Raw<AnyGlobalAccountDataEvent>>(json!({
        "type": "m.direct",
        "content": { "@alice:example.org": [
            "!dm:example.org", "!group-dm:example.org", "!public-dm:example.org", "!bot-dm:example.org"
        ] }
    }))
    .expect("direct data");
    server
        .mock_sync()
        .ok_and_run(&client, |response| {
            response.add_global_account_data(direct_data);
        })
        .await;
    for (room_id, count, join_rule, service_bot, _) in &cases {
        let mut builder = JoinedRoomBuilder::new(*room_id).set_joined_members_count(*count);
        if let Some(rule) = join_rule {
            builder = builder.add_state_event(events.room_join_rules(rule.clone()));
        }
        if *service_bot {
            builder = builder
                .add_state_event(events.member(bot))
                .add_state_event(events.member_hints(BTreeSet::from([bot.to_owned()])));
        }
        server.sync_room(&client, builder).await;
    }
    let requests_before = server
        .received_requests()
        .await
        .expect("recorded requests")
        .len();
    let kinds = room_kinds(&client).await;
    for (room_id, _, _, _, expected) in cases {
        assert_eq!(kinds.get(room_id.as_str()), Some(&expected), "{room_id}");
    }
    assert_eq!(
        server
            .received_requests()
            .await
            .expect("recorded requests")
            .len(),
        requests_before
    );
}
