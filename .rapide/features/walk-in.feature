Feature: Walk-in visit
  A walk-in goes from the front desk to the nurse, who rooms the patient,
  to the physician, who documents and signs the visit.

  Background:
    Given "Maya Day" is a patient of Northside
    And Northside offers "Same day" visits of 20 minutes
    And "Maya Day" walks in for a "Same day" visit with Dr. Brandt about "Follow up"

  Scenario: The visit goes from the front desk to the nurse to the physician
    Then the encounter of "Maya Day" has arrived with "Follow up" as chief complaint
    When the nurse records a height of 180 cm and a weight of 81 kg for "Maya Day"
    Then the body mass index of "Maya Day" is 25
    When the nurse completes the rooming of "Maya Day"
    And Dr. Brandt documents the visit of "Maya Day" with the diagnosis "Hypertension" and the plan "Review at next visit"
    And the Northside physician signs the visit of "Maya Day"
    Then the visit of "Maya Day" is signed
    And the chart of "Maya Day" holds the records of the signed visit

  Scenario: Only the physician signs the visit
    When the nurse completes the rooming of "Maya Day"
    And Dr. Brandt documents the visit of "Maya Day" with the diagnosis "Hypertension" and the plan "Review at next visit"
    And the Northside nurse signs the visit of "Maya Day"
    Then the request is refused as forbidden

  Scenario: The front desk cannot open the encounter
    When the Northside receptionist opens the encounter of "Maya Day"
    Then the request is refused as forbidden
