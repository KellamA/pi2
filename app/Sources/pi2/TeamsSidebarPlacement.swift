import PiModels

/// Places only rows the project sidebar would already show, without using the agent's current membership. The projection
/// is PiModels' so that pi2-client-check runs the sidebar's own placement (Teams28.swift) and the phone's Now can share it.
typealias TeamsSidebarPlacement = TeamRunPlacement
