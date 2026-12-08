#[repr(u8)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    Valid = 0,
    Invalid = 1,
    Incomplete = 2,
    Limit = 3,
    Protected = 4,
}
