import { Wordmark } from "@/components/Wordmark";

export const metadata = { title: "Privacy" };

export default function Privacy() {
  return <main className="wrap document">
    <Wordmark/><h1>Privacy in Woney</h1>
    <p>Woney stores profile information and the financial records you connect or import. Members of a household share its accounts, transactions, budgets and goals.</p>
    <h2>Bank connections</h2>
    <p>Open Add an activity to see which connections are available. Use only simulated accounts when a method says test. Never enter real banking details in a test connection.</p>
    <p>For a live connection, sign in through your bank or the provider you choose. Review what you share in <a href="https://plaid.com/legal/#end-user-privacy-policy" target="_blank" rel="noreferrer">Plaid’s privacy policy</a> or <a href="https://flinks.com/privacy-policy/" target="_blank" rel="noreferrer">Flinks’ privacy policy</a>. Woney uses read-only access to import account details, balances and transactions. A household with live bank history stays private to its owner, even after disconnection.</p>
    <p>Woney stores a connection reference so it can refresh your activity. To stop future syncs, go to Account, then Linked banks and select Disconnect. Imported records stay in your household. For live Flinks connections, Woney also requests deletion of the linked login and associated data at Flinks. Check your bank or provider settings to review access there.</p>
    <h2>Statements and samples</h2>
    <p>When only sample statements are available, keep personal documents out of Woney. Previewing a statement does not save transactions. Importing adds selected rows to your household. Keep your own financial records outside the beta.</p>
    <h2>Assistant and privacy</h2>
    <p>AI chat is off by default. Turn it on or off in Account. Filters, charts and budgets work without AI.</p>
    <p>Woney calculates your figures on its server. In Summaries only, OpenAI receives a question type, general patterns and placeholders. Woney fills in names and amounts after the reply returns.</p>
    <p>Conversational chat and Web research let OpenAI receive filtered wording for ordinary conversation, including up to four recent exchanges in the same chat. Woney masks identifiers and exact amounts. It keeps statement files and raw transaction records out of model requests. Context can still reveal personal details, and generated answers can be wrong.</p>
    <p>Web research adds searches for public information. Woney builds searches from a fixed list of public topics and keeps your wording and records out of search queries. Check the sources before relying on an answer. Opening a citation takes you to a third-party website with its own privacy practices.</p>
    <p>To stop searches, select Web research in the composer and choose Conversational chat. To stop sharing filtered wording too, choose Summaries only. The choice resets when you reload the website or restart the app.</p>
    <p>Woney saves your conversations. Delete them in Assistant. Keep personal details, passwords and bank information out of chat and account names.</p>
    <h2>On this device</h2>
    <p>Woney uses browser storage and a session cookie to keep you signed in and remember your settings. Sign out on shared devices. To request account deletion, open Account while signed in and review what will be removed before confirming.</p>
  </main>;
}
