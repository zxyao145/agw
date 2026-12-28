"""Reject missing or skipped PostgreSQL correctness tests, even if dotnet exits zero."""
import argparse
from pathlib import Path
import xml.etree.ElementTree as ET

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("directory", type=Path)
parser.add_argument("--suite", choices=("all", "agents", "jobs", "projects", "files", "events", "extensions"), default="all")
args = parser.parse_args()

agent_tests = (
    "Postgres_ExpiredLease_TakeoverRejectsOldInstanceWrites",
    "Postgres_ConcurrentCommits_AssignContiguousSequences",
    "Postgres_UpgradeActiveExecutions_PreservesStateAndAllowsRecovery",
    "Postgres_ConcurrentStarts_ReserveCapacityBeforeLeasesAndReleaseOnFailure",
    "Postgres_ConcurrentBatchClaims_PreservePriorityAndFencePreviousLease",
    "ListenAsync_RolledBackSequenceAndCommittedChanges_PublishesOnlyCommittedNotifications",
    "Postgres_InterruptFromAnotherInstance_CountsUsageAfterWorkerExits",
    "Postgres_InterruptWithStoppedHolder_CountsUsageAfterLeaseDuration",
    "Postgres_TurnAcceptance_EnabledExtensionAdmissionBlocksDisableUntilCommit",
)
job_tests = (
    "Update_ProjectDeletedAfterJobRead_ReturnsConflict",
    "Update_ProjectDeletedAfterJobRead_ThrowsConflictAndLeavesNoJobRecords",
    "Enable_ConcurrentRequests_KeepTimerSubscriptionAndScheduleConsistent",
    "Upgrade_Postgres_RemovesJobTablesAndAddsConversationKind",
    "AcquireSharedAsync_ProjectLifecycleResource_WaitsForLegacyApplicationLockKey",
)
file_tests = (
    "WriteAsync_TwoHostsWithSameExpectedSha256_SerializesAndOnlyOneSucceeds",
    "WriteAsync_CancellationConnectionUnavailable_CommittedWriteAndNextWriteSucceed",
    "WriteAsync_LeaseLostBeforeCommit_StaleHolderFailsAndKeepsNewContent",
)
project_tests = (
    "ListAsync_Postgres_FiltersByUtcInstantAndPagesByTurnId",
    "ReadAsync_Postgres_CommittedCacheUsesDeltaAndRefreshesOverwrite",
    "WriteAsync_Postgres_SerializableAndSiblingConversationWrites_DoNotUpdateProjectRow",
    "WriteAsync_Postgres_LocksOwnedProjectForShareAndDeduplicatesConcurrentSpans",
)
event_tests = (
    "ListAsync_WaitingRecordsOnPostgres_PagesAcrossRecordKinds",
    "ListSchedulesAsync_NullDueAtOnPostgres_SortsLast",
)
extension_tests = (
    "PrepareAsync_MigratesPostgreSqlAndRetainsCompatibleSchema",
    "ValidateModelAsync_IndexOperationsCannotTargetAnotherExtension_PostgreSql",
    "TryUpdateGlobalAsync_ConcurrentHostsOnlyOneExpectedVersionWins",
    "AcquireBusinessAccessAsync_UsesTransactionSharedLockAgainstMigrationSessionLock",
    "UnloadAsync_AfterPrivateNpgsqlQuery_CollectibleGenerationIsReleased",
)
suites = {
    "agents": agent_tests,
    "jobs": job_tests,
    "projects": project_tests,
    "files": file_tests,
    "events": event_tests,
    "extensions": extension_tests,
}
required = (name for suite in suites.values() for name in suite) if args.suite == "all" else suites[args.suite]
results = [
    item
    for report in args.directory.glob("*.trx")
    for item in ET.parse(report).iter()
    if item.tag.endswith("}UnitTestResult")
]
for name in required:
    matches = [item for item in results if name in item.get("testName", "")]
    if not matches or any(item.get("outcome") != "Passed" for item in matches):
        raise SystemExit(f"Required PostgreSQL test did not pass: {name}")
print("Required PostgreSQL correctness tests executed and passed.")
