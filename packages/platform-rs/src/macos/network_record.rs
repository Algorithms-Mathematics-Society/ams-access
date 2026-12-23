//! What an exam's record says about its network protection, and when there is
//! something to add to it.

/// What the invigilator was told last, and what there is to add.
#[derive(Default)]
pub(super) struct Record {
    /// The record says that the network is open.
    pub open: bool,
    suspected: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum News {
    Lost(String),
    Holds,
}

impl Record {
    /// Follows what is wrong with the rules, if anything. One bad answer is not
    /// enough: while the Mac changes its network, one can be wrong.
    pub fn answer(&mut self, problem: Option<String>) -> Option<News> {
        let Some(problem) = problem else {
            self.suspected = false;
            return std::mem::take(&mut self.open).then_some(News::Holds);
        };
        let again = std::mem::replace(&mut self.suspected, true);
        (again && !std::mem::replace(&mut self.open, true)).then_some(News::Lost(problem))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn off() -> Option<String> {
        Some("pf is switched off".into())
    }

    #[test]
    fn a_loss_is_recorded_once_and_so_is_its_end() {
        let mut record = Record::default();
        assert_eq!(record.answer(None), None);
        // One wrong answer during a change of network.
        assert_eq!(record.answer(off()), None);
        assert_eq!(record.answer(None), None);

        assert_eq!(record.answer(off()), None);
        assert_eq!(record.answer(off()), Some(News::Lost(off().unwrap())));
        assert_eq!(record.answer(off()), None);
        assert_eq!(record.answer(None), Some(News::Holds));
        assert_eq!(record.answer(None), None);
    }

    /// The page recorded an open network at the start, so the first moment the
    /// protection holds is news and a problem before it is not.
    #[test]
    fn a_late_start_is_recorded_when_it_holds() {
        let mut record = Record {
            open: true,
            ..Record::default()
        };
        assert_eq!(record.answer(off()), None);
        assert_eq!(record.answer(off()), None);
        assert_eq!(record.answer(None), Some(News::Holds));
        assert_eq!(record.answer(None), None);
    }
}
