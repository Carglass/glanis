Feature: Chart access
  A patient's chart is open to the care team of their clinic only.

  Background:
    Given "Maya Day" is a patient of Northside

  Scenario: A physician opens the chart of a patient of their clinic
    When the Northside physician opens the chart of "Maya Day"
    Then the chart shows "Maya Day" born 1990-07-05 with no records yet

  Scenario: The front desk cannot open charts
    When the Northside receptionist opens the chart of "Maya Day"
    Then the request is refused as forbidden

  Scenario: Another clinic cannot see the patient
    When the Harbor physician opens the chart of "Maya Day"
    Then the request is refused as not found
