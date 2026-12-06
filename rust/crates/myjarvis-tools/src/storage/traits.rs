//! MemoryBackend trait for all storage backends.

use myjarvis_core::{myJarvisError, RetrievalResult};
use serde_json::Value;

pub trait MemoryBackend: Send + Sync {
    fn backend_id(&self) -> &str;
    fn store(
        &self,
        content: &str,
        source: &str,
        metadata: Option<&Value>,
    ) -> Result<String, myJarvisError>;
    fn retrieve(
        &self,
        query: &str,
        top_k: usize,
    ) -> Result<Vec<RetrievalResult>, myJarvisError>;
    fn delete(&self, doc_id: &str) -> Result<bool, myJarvisError>;
    fn clear(&self) -> Result<(), myJarvisError>;
    fn count(&self) -> Result<usize, myJarvisError>;
}
