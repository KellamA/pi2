import Foundation
import PiModels

func checkReadFolders() {
    let fixture = """
        {"id":"fixture","name":"Read folders fixture","description":"","color":"blue","instructions":"",
         "access":"read","delegates":[],"createdAt":0}
        """
    guard var agent = try? JSONDecoder().decode(AgentProfile.self, from: Data(fixture.utf8)) else { fail("read folders: old agent did not decode") }
    let first = "/Example/Project handbooks"
    let second = "/Example/Research notes"
    guard AgentReadFolders.isVisible(access: agent.access), agent.asSaved.readFolders == [] else { fail("read folders: a Read files agent starts with the section and an empty list") }
    let empty = agent.asSaved.readFolders ?? []
    let one = AgentReadFolders.adding(to: empty) { first }
    let two = AgentReadFolders.adding(to: one) { second }
    guard two == [first, second], AgentReadFolders.adding(to: two, pick: { first }) == two, AgentReadFolders.adding(to: two, pick: { nil }) == two else {
        fail("read folders: the fixture picker adds a new path, not a duplicate or a cancelled choice")
    }
    let full = (0..<20).map { "/Example/Folder \($0)" }
    guard AgentReadFolders.adding(to: full, pick: { fail("read folders: the picker opened once the list was full") }) == full else {
        fail("read folders: the list exceeded twenty")
    }
    agent.readFolders = two
    agent.access = "ask"
    guard ["none", "ask", "full"].allSatisfy({ !AgentReadFolders.isVisible(access: $0) }), agent.payload["readFolders"] as? [String] == two else {
        fail("read folders: other access levels hide the list without forgetting it")
    }
    agent.readFolders = AgentReadFolders.removing(first, from: two)
    guard agent.payload["readFolders"] as? [String] == [second] else { fail("read folders: remove changes the saved list") }
    print("pi2-client-check: Read files folder fixtures add, cancel, deduplicate, cap, hide, preserve and remove without a panel")
}
