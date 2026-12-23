use tungstn_core::voip::types::{
    DirectCallEligibility as CoreDirectCallEligibility, IceCandidate as CoreIceCandidate,
    RtcCallIntent as CoreRtcCallIntent, VoipE2eeAuthority as CoreVoipE2eeAuthority,
    VoipE2eeStatus as CoreVoipE2eeStatus, VoipJoinResult as CoreVoipJoinResult,
};
use tungstn_ipc_types::{
    DirectCallEligibility as IpcDirectCallEligibility, IceCandidate as IpcIceCandidate,
    RtcCallIntent as IpcRtcCallIntent, VoipE2eeAuthority as IpcVoipE2eeAuthority,
    VoipE2eeStatus as IpcVoipE2eeStatus, VoipJoinResult as IpcVoipJoinResult,
};

macro_rules! assert_identical_type {
    ($core:ty, $ipc:ty) => {{
        let canonical: Option<$ipc> = None::<$core>;
        let compatibility: Option<$core> = canonical;
        assert!(compatibility.is_none());
    }};
}

#[test]
fn voip_wire_types_remain_identical_at_the_core_compatibility_paths() {
    assert_identical_type!(CoreDirectCallEligibility, IpcDirectCallEligibility);
    assert_identical_type!(CoreIceCandidate, IpcIceCandidate);
    assert_identical_type!(CoreRtcCallIntent, IpcRtcCallIntent);
    assert_identical_type!(CoreVoipE2eeAuthority, IpcVoipE2eeAuthority);
    assert_identical_type!(CoreVoipE2eeStatus, IpcVoipE2eeStatus);
    assert_identical_type!(CoreVoipJoinResult, IpcVoipJoinResult);
}
