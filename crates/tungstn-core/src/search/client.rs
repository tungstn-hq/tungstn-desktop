use crate::{
    client::AuthenticatedClient,
    error::Result,
    search::{SearchIndexService, SearchResponse, SearchRoomInfo, SearchScope},
};

impl SearchIndexService {
    /// Search on behalf of one exact authenticated runtime generation.
    pub async fn search_messages_for_client(
        &self,
        client: &AuthenticatedClient,
        query: String,
        scope: SearchScope,
        limit: usize,
        rooms: Vec<SearchRoomInfo>,
    ) -> Result<SearchResponse> {
        self.search_messages(
            client.matrix_client(),
            client.client_id().to_owned(),
            query,
            scope,
            limit,
            rooms,
        )
        .await
    }

    /// Continue a search on the same authenticated runtime generation.
    pub async fn search_messages_next_for_client(
        &self,
        client: &AuthenticatedClient,
        handle: String,
    ) -> Result<SearchResponse> {
        self.search_messages_next(
            client.matrix_client(),
            client.client_id().to_owned(),
            handle,
        )
        .await
    }
}
