#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(C)]
pub enum Role {
    Administrator = 0,
    Manager = 1,
    Waiter = 2,
    Chef = 3,
    Bartender = 4,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(C)]
pub enum Action {
    ViewAllOrders = 0,
    Override = 1,
    ManageInventory = 2,
    ViewReports = 3,
    OrderEntryBar = 4,
    OrderEntryGrill = 5,
    OrderEntryRestaurant = 6,
    ViewOwnTables = 7,
    ViewEntityOrders = 8,
    FulfillOrder = 9,
    ManageRbac = 10,
    SystemConfig = 11,
}

pub fn check_permission(role: Role, action: Action) -> bool {
    use Action::*;
    match role {
        Role::Administrator => true,
        Role::Manager => matches!(
            action,
            ViewAllOrders | Override | ManageInventory | ViewReports
        ),
        Role::Waiter => matches!(
            action,
            OrderEntryBar | OrderEntryGrill | OrderEntryRestaurant | ViewOwnTables
        ),
        Role::Chef | Role::Bartender => matches!(action, ViewEntityOrders | FulfillOrder),
    }
}
