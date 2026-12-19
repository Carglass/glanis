Feature: Front desk registration
  The front desk registers patients. Only signed-in staff with a front desk
  role can, and a patient belongs to the clinic that registered them.

  Scenario: The receptionist registers a patient
    When the Northside receptionist registers "Maya Day" born 1990-07-05
    Then the registration of "Maya Day" succeeds
    And "Maya Day" is in the Northside patient list
    But "Maya Day" is not in the Harbor patient list

  Scenario: Registering needs a signed-in staff member
    When someone who is not signed in registers "Maya Day"
    Then the request is refused as unauthorized

  Scenario: A nurse cannot register patients
    When the Northside nurse registers "Maya Day" born 1990-07-05
    Then the request is refused as forbidden
