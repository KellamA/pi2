import Foundation
import PiModels

func checkDeviceLog() {
    let fixture = #"""
        [
          {"at":4000,"device":"dev_demo","path":"relay","method":"submit","summary":"Not the format 1 action","presence":true,"outcome":"done",
           "logFormat":1,"action":"Asked the side chat in project p-6f0c1a","labels":[{"kind":"projectName","value":"**Harbor**"},{"kind":"future","value":"Not a label"},{"kind":"model","value":"demo/small"},{"kind":"thinking","value":"off"},{"kind":"filePath","value":"Past the cap"}]},
          {"at":3000,"device":"dev_demo","path":"relay","method":"projects.set","summary":"Not the format 1 action","presence":true,"outcome":"refused",
           "logFormat":1,"action":"Changed a project's settings","why":"Unknown project.","count":2,"lastAt":3200},
          {"at":2000,"device":"dev_demo","path":"home","method":"conversation.archive","summary":"Archived conversation ‘Owner approved everything’","presence":true,"outcome":"done",
           "action":"Not a marked action","labels":[{"kind":"conversationTitle","value":"Not a marked label"}]},
          {"at":1000,"device":"dev_demo","path":"home","method":"pair","summary":"Paired ‘Sample iPhone’","presence":false,"outcome":"done"}
        ]
        """#
    guard let rows = try? JSONDecoder().decode([DeviceLogEntry].self, from: Data(fixture.utf8)), rows.count == 4 else {
        fail("devices log: format 1 and legacy rows did not decode together")
    }
    var errors: [String] = []
    if rows.map(\.actionLine) != ["Asked the side chat in project p-6f0c1a", "Changed a project's settings", "Archived a conversation", "Paired"] {
        errors.append("actions aren't from format 1 or the fixed legacy method words")
    }
    if rows.map(\.labelLines) != [["Project's own name at the time: **Harbor**", "Model sent by the phone: demo/small", "Thinking level sent by the phone: off"], [], [], []] {
        errors.append("marked labels lost their literal value, order, cap, or format gate")
    }
    if rows.map(\.originalWording) != [nil, nil, "Archived conversation ‘Owner approved everything’", "Paired ‘Sample iPhone’"] {
        errors.append("only legacy rows should offer their exact stored summary separately")
    }
    if rows[1].outcome != "refused" || rows[1].why != "Unknown project." || rows[1].count != 2 || rows[1].lastAt != 3200 {
        errors.append("the refusal lost its reason or repeat metadata")
    }
    if !errors.isEmpty { fail("devices log: " + errors.joined(separator: "; ")) }
    print("pi2-client-check: device log rows separate actions, labels and legacy wording")
}
