/**
 * Bentraincode Init Orchestrator
 * Runs last, verifies data banks, and ensures UI responsiveness.
 */
(function() {
    console.log('🚀 Bentrain Rail Explorer initialized');

    // Ensure rover catalog renders
    if (typeof window.renderRoversPane === 'function') {
        window.renderRoversPane();
    }
})();
