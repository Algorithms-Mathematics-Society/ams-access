//! Events the disk refused, kept in memory until they are sent or written.
//! They follow the stored events of their session, in the order they came.
use crate::event_store::SessionBinding;
use std::collections::VecDeque;

/// As many as the diagnostics keep, the oldest dropped first.
const MAX_EVENTS: usize = 1000;
const MAX_BYTES: usize = 4 * 1024 * 1024;

struct Event {
    id: u64,
    /// The line the spool would hold.
    line: Vec<u8>,
}

struct Session {
    binding: SessionBinding,
    events: VecDeque<Event>,
    /// Some may be on their way to the server. Written down now, they would be
    /// sent a second time from the disk.
    sending: bool,
    /// The run was closed meanwhile, which its file has to say in the end.
    closed: bool,
}

#[derive(Default)]
pub struct HeldEvents {
    sessions: Vec<Session>,
    count: usize,
    bytes: usize,
    last_id: u64,
}

impl HeldEvents {
    fn session(&mut self, binding: &SessionBinding) -> Option<&mut Session> {
        self.sessions
            .iter_mut()
            .find(|session| &session.binding == binding)
    }

    pub fn is_empty(&self) -> bool {
        self.count == 0
    }

    pub fn holds(&self, binding: &SessionBinding) -> bool {
        self.sessions
            .iter()
            .any(|session| &session.binding == binding)
    }

    pub fn bindings(&self) -> Vec<SessionBinding> {
        self.sessions
            .iter()
            .map(|session| session.binding.clone())
            .collect()
    }

    pub fn push(&mut self, binding: &SessionBinding, line: Vec<u8>) {
        self.last_id += 1;
        self.count += 1;
        self.bytes += line.len();
        let event = Event {
            id: self.last_id,
            line,
        };
        if let Some(session) = self.session(binding) {
            session.closed = false;
            session.events.push_back(event);
        } else {
            self.sessions.push(Session {
                binding: binding.clone(),
                events: VecDeque::from([event]),
                sending: false,
                closed: false,
            });
        }
        while self.count > MAX_EVENTS || self.bytes > MAX_BYTES {
            let oldest = self
                .sessions
                .iter_mut()
                .min_by_key(|session| session.events.front().map_or(u64::MAX, |event| event.id));
            let Some(event) = oldest.and_then(|session| session.events.pop_front()) else {
                break;
            };
            self.count -= 1;
            self.bytes -= event.line.len();
            self.sessions.retain(|session| !session.events.is_empty());
        }
    }

    /// The next events to send, oldest first, each with its id.
    pub fn send(&mut self, binding: &SessionBinding) -> impl Iterator<Item = (u64, &[u8])> {
        self.session(binding).into_iter().flat_map(|session| {
            session.sending = true;
            session
                .events
                .iter()
                .map(|event| (event.id, event.line.as_slice()))
        })
    }

    /// Everything up to `id` was sent.
    pub fn sent(&mut self, binding: &SessionBinding, id: u64) {
        let Some(session) = self.session(binding) else {
            return;
        };
        session.sending = false;
        let (mut count, mut bytes) = (0, 0);
        while session.events.front().is_some_and(|event| event.id <= id) {
            count += 1;
            bytes += session.events.pop_front().map_or(0, |e| e.line.len());
        }
        self.count -= count;
        self.bytes -= bytes;
        self.sessions.retain(|session| !session.events.is_empty());
    }

    /// The request that was under way has ended without an answer that counts.
    pub fn not_sending(&mut self, binding: &SessionBinding) {
        if let Some(session) = self.session(binding) {
            session.sending = false;
        }
    }

    pub fn close(&mut self, binding: &SessionBinding) {
        if let Some(session) = self.session(binding) {
            session.closed = true;
        }
    }

    /// All lines of a session for the disk, and whether its run is closed.
    pub fn to_write(&self, binding: &SessionBinding) -> Option<(Vec<u8>, bool)> {
        let session = self
            .sessions
            .iter()
            .find(|session| &session.binding == binding && !session.sending)?;
        let lines = session
            .events
            .iter()
            .flat_map(|event| event.line.iter().copied())
            .collect();
        Some((lines, session.closed))
    }

    /// The disk has them now.
    pub fn written(&mut self, binding: &SessionBinding) {
        self.sent(binding, u64::MAX);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn binding(session: &str) -> SessionBinding {
        SessionBinding::new("https://exam.invalid", session).unwrap()
    }

    #[test]
    fn the_oldest_go_first_when_there_are_too_many() {
        let (a, b) = (binding("a"), binding("b"));
        let mut held = HeldEvents::default();
        held.push(&a, vec![1]);
        for _ in 0..MAX_EVENTS {
            held.push(&b, vec![2]);
        }
        assert!(!held.holds(&a), "the oldest, of whichever session");
        assert_eq!(held.count, MAX_EVENTS);
        // Dropped while they were being sent: the answer still removes the right ones.
        let through = held.send(&b).nth(9).unwrap().0;
        for _ in 0..5 {
            held.push(&b, vec![3]);
        }
        held.sent(&b, through);
        assert_eq!(held.count, MAX_EVENTS - 5);

        let mut held = HeldEvents::default();
        for _ in 0..20 {
            held.push(&a, vec![0; 256 * 1024]);
        }
        assert_eq!((held.count, held.bytes), (16, MAX_BYTES));
        held.written(&a);
        assert!(held.is_empty());
        assert_eq!(held.bytes, 0);
    }
}
