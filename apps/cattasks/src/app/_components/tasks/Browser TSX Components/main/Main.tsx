import styles from './Main.module.css';
import MainTaskContentPanel from "./MainTaskContentPanel";
import MainCodeEditor from "./MainCodeEditor";
import {isWarhammerTheme, useCatTasksTheme} from '../taskDashboard/CatTasksTheme';
import {SavedSolutionProvider} from './MainTaskSavedSolution';

interface MainProps {
    readonly className?: string;
}

export default function Main({className}: MainProps) {
    const {theme} = useCatTasksTheme();

    return (
        <div
            className={`${styles.mainContainer} ${className ?? ''}`}
            data-cattasks-workspace-content=""
            data-khorne-workspace={isWarhammerTheme(theme) ? '' : undefined}
        >
            <SavedSolutionProvider>
                <MainTaskContentPanel className={styles.taskContentPanelContainer}/>
                <MainCodeEditor className={styles.codeEditor}/>
            </SavedSolutionProvider>
        </div>
    )
}
